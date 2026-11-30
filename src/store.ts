import { randomBytes } from 'node:crypto';
import {
  open, rename, rm, stat, writeFile, readFile, unlink, rmdir,
} from 'node:fs/promises';
import path from 'node:path';
import {
  CHUNK_SIZE, CHUNK_ID_BYTES, UPLOAD_SEGMENT_SIZE, GC_SWEEP_DELAY_MS, PACK_SIZE,
} from './config.js';
import { chunkId, ObjectHasher } from './hashing.js';
import { encodeIndex, decodeIndex, type IndexEntry } from './index-codec.js';
import {
  atomicWriteFile, ensureDir, fsyncDir, fsyncFile, listDir, readJsonFile,
  removeQuiet, writeJsonFileAtomic,
} from './fsutil.js';

export interface UploadMeta {
  id: string;
  object: string;
  size: number;
  sha256: string | null;
  segmentSize: number;
  createdAt: string;
}

export interface Manifest {
  object: string;
  version: number;
  size: number;
  sha256: string;
  chunkSize: number;
  createdAt: string;
}

/** 块在 pack 文件中的定位信息。 */
interface ChunkLoc {
  pack: string;
  offset: number;
  length: number;
}

interface PackWriter {
  pack: string;
  fh: import('node:fs/promises').FileHandle;
  size: number;
  chunks: Map<string, { offset: number; length: number }>;
}

export interface GcStats {
  scannedChunks: number;
  reclaimedChunks: number;
  reclaimedBytes: number;
  liveChunks: number;
  pinnedSkipped: number;
  packsBefore: number;
  packsAfter: number;
}

const SEG_PREFIX = 'seg-';

function segName(index: number): string {
  return `${SEG_PREFIX}${String(index).padStart(10, '0')}`;
}

/** 校验对象名：非空、单段不允许 . / ..、不含反斜杠，长度受限。 */
export function validateObjectName(name: unknown): asserts name is string {
  if (typeof name !== 'string' || name.length === 0 || name.length > 200) {
    throw new HttpError(400, 'invalid object name');
  }
  if (name.includes('\\') || name.startsWith('/') || name.endsWith('/')) {
    throw new HttpError(400, 'invalid object name');
  }
  for (const seg of name.split('/')) {
    if (seg === '' || seg === '.' || seg === '..') {
      throw new HttpError(400, 'invalid object name');
    }
  }
}

export class HttpError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
  }
}

export class Store {
  readonly root: string;
  private readonly packsDir: string;
  private readonly indexDir: string;
  private readonly objectsDir: string;
  private readonly uploadsDir: string;
  private readonly gcStateFile: string;

  /** 发布与 GC 互斥：保证清单引用的块不会被正在进行的回收删掉。 */
  private lockChain: Promise<unknown> = Promise.resolve();

  /** 进行中下载所 pin 的内容块 ID 引用计数，GC 必须保留这些块。 */
  private readonly pins = new Map<string, number>();

  /** 内容块 ID -> pack 定位（启动时从 index/ 重建）。 */
  private readonly locIndex = new Map<string, ChunkLoc>();

  constructor(root: string) {
    this.root = root;
    this.packsDir = path.join(root, 'packs');
    this.indexDir = path.join(root, 'index');
    this.objectsDir = path.join(root, 'objects');
    this.uploadsDir = path.join(root, 'uploads');
    this.gcStateFile = path.join(root, 'gc-state.json');
  }

  async init(): Promise<void> {
    await ensureDir(this.packsDir);
    await ensureDir(this.indexDir);
    await ensureDir(this.objectsDir);
    await ensureDir(this.uploadsDir);
    await removeQuiet(this.gcStateFile);
    await this.cleanTempFiles(this.root);
    await this.rebuildIndex();
  }

  private async cleanTempFiles(dir: string): Promise<void> {
    for (const name of await listDir(dir)) {
      const full = path.join(dir, name);
      if (name.startsWith('.tmp-') || name.startsWith('.staging-')) {
        await removeQuiet(full);
        continue;
      }
      const st = await stat(full);
      if (st.isDirectory()) await this.cleanTempFiles(full);
    }
  }

  /** 启动时从 index/*.pidx 重建内存块索引；孤儿 pack（无索引）清理掉。 */
  private async rebuildIndex(): Promise<void> {
    this.locIndex.clear();
    const indexedPacks = new Set<string>();
    for (const file of await listDir(this.indexDir)) {
      if (!file.endsWith('.pidx')) continue;
      const buf = await readFile(path.join(this.indexDir, file));
      for (const e of decodeIndex(buf)) {
        indexedPacks.add(file.replace(/\.pidx$/, ''));
        this.locIndex.set(e.id, {
          pack: file.replace(/\.pidx$/, ''), offset: e.offset, length: e.length,
        });
      }
    }
    for (const p of await listDir(this.packsDir)) {
      if (!indexedPacks.has(p)) await removeQuiet(path.join(this.packsDir, p));
    }
  }

  private withLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.lockChain.then(fn, fn);
    this.lockChain = run.catch(() => undefined);
    return run;
  }

  // ---------- 路径 ----------

  private encodeObject(name: string): string {
    return name.split('/').map(encodeURIComponent).join('/');
  }

  private objectDir(name: string): string {
    return path.join(this.objectsDir, this.encodeObject(name));
  }

  private manifestFile(name: string, version: number): string {
    return path.join(this.objectDir(name), `v${version}.json`);
  }

  /** 块顺序文件：每个内容块 ID 以 16 字节二进制连续存放，按对象字节顺序排列。 */
  private orderFile(name: string, version: number): string {
    return path.join(this.objectDir(name), `v${version}.order`);
  }

  private packFile(pack: string): string {
    return path.join(this.packsDir, pack);
  }

  private indexFile(pack: string): string {
    return path.join(this.indexDir, `${pack}.pidx`);
  }

  private uploadDir(id: string): string {
    return path.join(this.uploadsDir, id);
  }

  private segmentFile(id: string, index: number): string {
    return path.join(this.uploadDir(id), segName(index));
  }

  // ---------- 上传会话 ----------

  async createUpload(object: string, size: number, sha256: string | null): Promise<UploadMeta> {
    validateObjectName(object);
    if (!Number.isInteger(size) || size <= 0) {
      throw new HttpError(400, 'size must be a positive integer');
    }
    if (sha256 !== null && !/^[0-9a-f]{64}$/.test(sha256)) {
      throw new HttpError(400, 'sha256 must be 64 lowercase hex chars or null');
    }
    const id = randomBytes(16).toString('hex');
    const dir = this.uploadDir(id);
    await ensureDir(dir);
    const meta: UploadMeta = {
      id, object, size, sha256,
      segmentSize: UPLOAD_SEGMENT_SIZE,
      createdAt: new Date().toISOString(),
    };
    await writeJsonFileAtomic(path.join(dir, 'meta.json'), meta);
    return meta;
  }

  private async getUploadMeta(id: string): Promise<UploadMeta> {
    try {
      return await readJsonFile<UploadMeta>(path.join(this.uploadDir(id), 'meta.json'));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new HttpError(404, 'upload session not found');
      }
      throw err;
    }
  }

  /**
   * 统计磁盘上从 0 起连续存在的段数量。段文件用严格递增序号命名，
   * 已确认位置 = 连续段覆盖字节数，无需状态文件，重启后天然恢复。
   */
  private async countSegments(id: string): Promise<number> {
    const indices: number[] = [];
    for (const name of await listDir(this.uploadDir(id))) {
      const m = /^seg-(\d+)$/.exec(name);
      if (m) indices.push(Number(m[1]));
    }
    indices.sort((a, b) => a - b);
    let n = 0;
    for (const idx of indices) {
      if (idx !== n) break;
      n += 1;
    }
    return n;
  }

  private expectedSegmentCount(size: number): number {
    return Math.ceil(size / UPLOAD_SEGMENT_SIZE);
  }

  async uploadStatus(id: string): Promise<{ confirmed: number; size: number; complete: boolean }> {
    const meta = await this.getUploadMeta(id);
    const n = await this.countSegments(id);
    const confirmed = n === this.expectedSegmentCount(meta.size)
      ? meta.size
      : n * UPLOAD_SEGMENT_SIZE;
    return { confirmed, size: meta.size, complete: confirmed === meta.size };
  }

  /**
   * 写入一个上传分段（64 KiB 对齐，末段可更短）：
   * 只接受紧接已确认位置的分段；相同字节重发幂等，字节不同返回 409。
   * 段字节先 fsync 落盘再 rename；服务端确认（响应）永远晚于持久化。
   */
  async putSegment(id: string, offset: number, data: Buffer): Promise<{ confirmed: number; size: number; duplicated: boolean }> {
    const meta = await this.getUploadMeta(id);
    if (!Number.isInteger(offset) || offset < 0 || offset >= meta.size) {
      throw new HttpError(400, 'invalid offset');
    }
    if (offset % UPLOAD_SEGMENT_SIZE !== 0) {
      throw new HttpError(400, `offset must be a multiple of ${UPLOAD_SEGMENT_SIZE}`);
    }
    if (data.length === 0 || data.length > UPLOAD_SEGMENT_SIZE) {
      throw new HttpError(400, `segment length must be 1..${UPLOAD_SEGMENT_SIZE} bytes`);
    }
    const isLast = offset + data.length === meta.size;
    if (!isLast && data.length !== UPLOAD_SEGMENT_SIZE) {
      throw new HttpError(400, 'only the final segment may be shorter than the segment size');
    }
    if (offset + data.length > meta.size) {
      throw new HttpError(400, 'segment exceeds declared object size');
    }

    const index = offset / UPLOAD_SEGMENT_SIZE;
    const count = await this.countSegments(id);
    const segPath = this.segmentFile(id, index);

    if (index < count) {
      const existing = await readFile(segPath);
      if (!existing.equals(data)) throw new HttpError(409, 'segment retransmitted with different bytes');
      const status = await this.uploadStatus(id);
      return { confirmed: status.confirmed, size: meta.size, duplicated: true };
    }
    if (index > count) {
      throw new HttpError(409, `gap detected: resume from confirmed offset ${count * UPLOAD_SEGMENT_SIZE}`);
    }

    try {
      const existing = await readFile(segPath);
      if (!existing.equals(data)) throw new HttpError(409, 'segment retransmitted with different bytes');
      const status = await this.uploadStatus(id);
      return { confirmed: status.confirmed, size: meta.size, duplicated: true };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }

    const dir = this.uploadDir(id);
    const tmp = path.join(dir, `.tmp-seg-${segName(index)}-${process.pid}`);
    await writeFile(tmp, data);
    await fsyncFile(tmp);
    await rename(tmp, segPath);

    const status = await this.uploadStatus(id);
    return { confirmed: status.confirmed, size: meta.size, duplicated: false };
  }

  // ---------- pack 写入 ----------

  /** 打开当前可追加的 pack（小于 PACK_SIZE），没有则新建。 */
  private async openWritablePack(): Promise<PackWriter> {
    const packs = (await listDir(this.packsDir)).filter((p) => p.endsWith('.pack')).sort();
    for (let i = packs.length - 1; i >= 0; i -= 1) {
      const pack = packs[i]!;
      const st = await stat(this.packFile(pack));
      if (st.size < PACK_SIZE) {
        const fh = await open(this.packFile(pack), 'a');
        const chunks = await this.readIndexChunks(pack);
        return { pack, fh, size: st.size, chunks };
      }
    }
    const pack = `${Date.now().toString(36)}-${randomBytes(4).toString('hex')}.pack`;
    const fh = await open(this.packFile(pack), 'a');
    return { pack, fh, size: 0, chunks: new Map() };
  }

  private async readIndexChunks(pack: string): Promise<Map<string, { offset: number; length: number }>> {
    let entries: IndexEntry[];
    try {
      entries = decodeIndex(await readFile(this.indexFile(pack)));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return new Map();
      throw err;
    }
    return new Map(entries.map((e) => [e.id, { offset: e.offset, length: e.length }]));
  }

  private async flushPackIndex(w: PackWriter): Promise<void> {
    const entries: IndexEntry[] = [...w.chunks.entries()]
      .map(([id, loc]) => ({ id, offset: loc.offset, length: loc.length }))
      .sort((a, b) => a.offset - b.offset);
    await atomicWriteFile(this.indexFile(w.pack), encodeIndex(entries));
  }

  /** 把一个 512B 内容块追加进 pack（内容寻址，已存在则跳过），返回块 ID 顺序项。 */
  private async appendChunk(cid: string, part: Buffer, w: PackWriter): Promise<void> {
    if (this.locIndex.has(cid)) return;
    if (w.size + part.length > PACK_SIZE) {
      await w.fh.sync();
      await w.fh.close();
      await this.flushPackIndex(w);
      const next = await this.openWritablePack();
      w.pack = next.pack; w.fh = next.fh; w.size = next.size; w.chunks = next.chunks;
    }
    const offset = w.size;
    await w.fh.write(part);
    w.chunks.set(cid, { offset, length: part.length });
    this.locIndex.set(cid, { pack: w.pack, offset, length: part.length });
    w.size += part.length;
  }

  /**
   * 发布上传：校验完整覆盖 -> 暂存段切分为 512B 内容块追加进 pack
   * -> fsync pack -> 落盘索引 -> 原子写清单与块顺序 -> 删除会话。
   * 清单落盘前，任何读取请求都看不到该版本。发布与 GC 互斥。
   */
  async publishUpload(id: string): Promise<Manifest> {
    return this.withLock(async () => {
      const meta = await this.getUploadMeta(id);
      const dir = this.uploadDir(id);
      const totalSegs = this.expectedSegmentCount(meta.size);
      if ((await this.countSegments(id)) !== totalSegs) {
        throw new HttpError(409, `upload incomplete: expected ${totalSegs} segments`);
      }
      for (let i = 0; i < totalSegs; i += 1) {
        const expected = Math.min(UPLOAD_SEGMENT_SIZE, meta.size - i * UPLOAD_SEGMENT_SIZE);
        const st = await stat(this.segmentFile(id, i));
        if (st.size !== expected) {
          throw new HttpError(409, `corrupt segment ${i}: expected ${expected} bytes, got ${st.size}`);
        }
      }

      const hasher = new ObjectHasher();
      const order: string[] = [];
      const writer = await this.openWritablePack();
      try {
        for (let i = 0; i < totalSegs; i += 1) {
          const data = await readFile(this.segmentFile(id, i));
          hasher.update(data);
          for (let off = 0; off < data.length; off += CHUNK_SIZE) {
            const part = data.subarray(off, Math.min(off + CHUNK_SIZE, data.length));
            const cid = chunkId(part);
            if (cid.length !== CHUNK_ID_BYTES * 2) throw new Error('chunk id length mismatch');
            order.push(cid);
            await this.appendChunk(cid, part, writer);
          }
        }
        // 先持久化 pack 数据与索引，再让版本可见
        await writer.fh.sync();
        await writer.fh.close();
        await this.flushPackIndex(writer);
        await fsyncDir(this.packsDir);
        await fsyncDir(this.indexDir);
      } catch (err) {
        await writer.fh.close().catch(() => undefined);
        throw err;
      }

      const { sha256, size } = hasher.digest();
      if (meta.sha256 && meta.sha256 !== sha256) {
        throw new HttpError(409, `sha256 mismatch: expected ${meta.sha256}, got ${sha256}`);
      }

      const versions = await this.listVersions(meta.object);
      const version = versions.length === 0 ? 1 : Math.max(...versions) + 1;
      const manifest: Manifest = {
        object: meta.object, version, size, sha256,
        chunkSize: CHUNK_SIZE, createdAt: new Date().toISOString(),
      };

      // 块顺序（二进制，CHUNK_ID_BYTES/块）与清单一起原子落盘；这一步之后版本才可见
      const orderBuf = Buffer.alloc(order.length * CHUNK_ID_BYTES);
      order.forEach((cid, i) => orderBuf.write(cid, i * CHUNK_ID_BYTES, 'hex'));
      await atomicWriteFile(this.orderFile(meta.object, version), orderBuf);
      await writeJsonFileAtomic(this.manifestFile(meta.object, version), manifest);
      await fsyncDir(this.objectDir(meta.object));

      await rm(dir, { recursive: true, force: true });
      await fsyncDir(this.uploadsDir);
      return manifest;
    });
  }

  // ---------- 读取 ----------

  private async readManifest(name: string, version: number): Promise<Manifest> {
    try {
      return await readJsonFile<Manifest>(this.manifestFile(name, version));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new HttpError(404, `version ${version} of object ${name} not found`);
      }
      throw err;
    }
  }

  private async readOrder(name: string, version: number, count: number): Promise<string[]> {
    const buf = await readFile(this.orderFile(name, version));
    if (buf.length !== count * CHUNK_ID_BYTES) {
      throw new HttpError(500, 'order file length mismatch');
    }
    const out: string[] = new Array(count);
    for (let i = 0; i < count; i += 1) {
      out[i] = buf.subarray(i * CHUNK_ID_BYTES, (i + 1) * CHUNK_ID_BYTES).toString('hex');
    }
    return out;
  }

  async listVersions(name: string): Promise<number[]> {
    const out: number[] = [];
    for (const f of await listDir(this.objectDir(name))) {
      const m = /^v(\d+)\.json$/.exec(f);
      if (m) out.push(Number(m[1]));
    }
    return out.sort((a, b) => a - b);
  }

  async listObjects(): Promise<Array<{ object: string; versions: number[] }>> {
    // 对象名可含斜杠（嵌套目录），需递归收集所有 vN.json 清单
    const found = new Map<string, number[]>();
    const walk = async (dir: string, rel: string): Promise<void> => {
      for (const entry of await listDir(dir)) {
        const full = path.join(dir, entry);
        const st = await stat(full);
        if (st.isDirectory()) {
          await walk(full, rel === '' ? entry : `${rel}/${entry}`);
          continue;
        }
        const m = /^v(\d+)\.json$/.exec(entry);
        if (m) {
          const name = rel.split('/').map(decodeURIComponent).join('/');
          const arr = found.get(name) ?? [];
          arr.push(Number(m[1]));
          found.set(name, arr);
        }
      }
    };
    await walk(this.objectsDir, '');
    return [...found.entries()]
      .map(([object, versions]) => ({ object, versions: versions.sort((a, b) => a - b) }))
      .sort((a, b) => a.object.localeCompare(b.object));
  }

  /**
   * 解析版本（支持 latest），在 GC/发布互斥锁内 pin 住该版本全部内容块。
   * 锁只覆盖「读清单/顺序 + pin」瞬间，流式读取在锁外进行，
   * 因此慢下载不会阻塞其他对象的回收。
   */
  async openVersion(name: string, version: number | 'latest'): Promise<{ manifest: Manifest; release: () => void }> {
    return this.withLock(async () => {
      let v = version;
      if (v === 'latest') {
        const versions = await this.listVersions(name);
        if (versions.length === 0) throw new HttpError(404, `object ${name} not found`);
        v = versions[versions.length - 1]!;
      }
      const manifest = await this.readManifest(name, v);
      const chunkCount = Math.ceil(manifest.size / CHUNK_SIZE);
      const order = await this.readOrder(name, v, chunkCount);
      this.pin(order);
      const release = () => this.unpin(order);
      return { manifest, release };
    });
  }

  private pin(ids: string[]): void {
    for (const id of ids) this.pins.set(id, (this.pins.get(id) ?? 0) + 1);
  }

  private unpin(ids: string[]): void {
    for (const id of ids) {
      const n = this.pins.get(id) ?? 0;
      if (n <= 1) this.pins.delete(id);
      else this.pins.set(id, n - 1);
    }
  }

  /**
   * 顺序流式读取一个已打开版本的原始字节：按块顺序从对应 pack 取出，
   * 并校验内容寻址 ID。pin 保证读取期间块不会被 GC 回收。
   * 注意：openVersion 已持有 pin，这里通过同一 store 的 pins 保护。
   */
  async *readChunks(manifest: Manifest): AsyncGenerator<Buffer> {
    const chunkCount = Math.ceil(manifest.size / CHUNK_SIZE);
    const order = await this.readOrder(manifest.object, manifest.version, chunkCount);
    const handles = new Map<string, import('node:fs/promises').FileHandle>();
    try {
      for (let i = 0; i < order.length; i += 1) {
        const cid = order[i]!;
        const loc = this.locIndex.get(cid);
        if (!loc) throw new HttpError(500, `chunk ${cid} missing from index`);
        let fh = handles.get(loc.pack);
        if (!fh) {
          fh = await open(this.packFile(loc.pack), 'r');
          handles.set(loc.pack, fh);
        }
        const buf = Buffer.allocUnsafe(loc.length);
        await fh.read(buf, 0, loc.length, loc.offset);
        if (chunkId(buf) !== cid) throw new HttpError(500, 'chunk content id mismatch (corrupt data)');
        yield buf;
      }
    } finally {
      for (const fh of handles.values()) await fh.close().catch(() => undefined);
    }
  }

  // ---------- 删除与回收 ----------

  /** 删除指定版本的清单与块顺序。新读取立刻 404；已开始的下载因 pin 仍可读完。 */
  async deleteVersion(name: string, version: number): Promise<{ deleted: boolean }> {
    return this.withLock(async () => {
      const file = this.manifestFile(name, version);
      const existed = await removeQuiet(file);
      if (!existed) return { deleted: false };
      await removeQuiet(this.orderFile(name, version));
      await fsyncDir(this.objectDir(name));
      const dir = this.objectDir(name);
      if ((await listDir(dir)).length === 0) {
        await rmdir(dir).catch(() => undefined);
        await fsyncDir(this.objectsDir);
      }
      return { deleted: true };
    });
  }

  /**
   * mark-sweep 回收（pack 紧凑重写）：
   *  mark  —— 扫描所有现存版本的块顺序，收集存活内容块；pin 的块强制存活；
   *  sweep —— 把各 pack 中存活块紧凑拷贝进新 pack，更新索引，删除旧 pack。
   * 崩溃安全：旧 pack 在新 pack 与索引完整 fsync 后才删除；中途被杀，
   * 重启后未删版本依旧可读（locIndex 从索引重建），再次 GC 即可完成回收。
   */
  async gc(opts: { delayMs?: number } = {}): Promise<GcStats> {
    return this.withLock(async () => {
      const delay = opts.delayMs ?? GC_SWEEP_DELAY_MS;
      const packsBefore = (await listDir(this.packsDir)).filter((p) => p.endsWith('.pack')).length;
      await writeJsonFileAtomic(this.gcStateFile, {
        running: true, phase: 'mark', startedAt: new Date().toISOString(),
      });

      // ---- mark ----
      const pinnedOnly = new Set<string>();
      const live = new Set<string>();
      for (const id of this.pins.keys()) { live.add(id); pinnedOnly.add(id); } // pin 块强制保留
      for (const { object, versions } of await this.listObjects()) {
        for (const v of versions) {
          const m = await this.readManifest(object, v);
          const order = await this.readOrder(object, v, Math.ceil(m.size / CHUNK_SIZE));
          for (const cid of order) { live.add(cid); pinnedOnly.delete(cid); }
        }
      }

      await atomicWriteFile(this.gcStateFile, JSON.stringify({
        running: true, phase: 'sweep', liveChunks: live.size, startedAt: new Date().toISOString(),
      }));

      // ---- sweep：紧凑重写 ----
      const stats: GcStats = {
        scannedChunks: 0, reclaimedChunks: 0, reclaimedBytes: 0,
        liveChunks: live.size, pinnedSkipped: 0,
        packsBefore, packsAfter: 0,
      };

      const oldPacks = (await listDir(this.packsDir)).filter((p) => p.endsWith('.pack')).sort();
      let writer: PackWriter | null = null;
      const writers: PackWriter[] = [];
      const closed = new Set<PackWriter>();
      const ensureWriter = async (): Promise<PackWriter> => {
        const current: PackWriter | null = writer;
        if (current !== null && current.size < PACK_SIZE) return current;
        if (current !== null) {
          await current.fh.sync();
          await current.fh.close();
          await this.flushPackIndex(current);
          closed.add(current);
        }
        const pack = `gc-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}.pack`;
        const fh = await open(this.packFile(pack), 'a');
        const created: PackWriter = { pack, fh, size: 0, chunks: new Map() };
        writer = created;
        writers.push(created);
        // 故障注入点：第一个 gc-pack 已创建（旧数据完整、新数据开始落盘），
        // 在此等待可让 SIGKILL 稳定命中「回收进行到一半」的状态。
        if (delay > 0 && writers.length === 1) {
          await new Promise((r) => setTimeout(r, delay));
        }
        return created;
      };

      // ---- 阶段 1：把所有存活块紧凑写入全新的 gc- pack（旧 pack 原封不动）----
      for (const oldPack of oldPacks) {
        const entries = (await this.readIndexChunks(oldPack))
          .entries();
        const sorted = [...entries].sort((a, b) => a[1].offset - b[1].offset);
        // 整 pack 一次性读入内存（pack 上限 PACK_SIZE），避免逐块随机 read 的系统调用开销
        const packBuf = await readFile(this.packFile(oldPack));
        for (const [cid, loc] of sorted) {
          stats.scannedChunks += 1;
          const buf = packBuf.subarray(loc.offset, loc.offset + loc.length);
          if (live.has(cid)) {
            const w = await ensureWriter();
            const newOffset = w.size;
            await w.fh.write(buf);
            w.chunks.set(cid, { offset: newOffset, length: loc.length });
            w.size += loc.length;
          } else {
            stats.reclaimedChunks += 1;
            stats.reclaimedBytes += loc.length;
          }
        }
      }
      // 所有新 pack 的数据与索引完整落盘（轮换时已关闭的句柄跳过）
      for (const w of writers) {
        if (closed.has(w)) continue;
        await w.fh.sync();
        await w.fh.close();
        await this.flushPackIndex(w);
      }
      await fsyncDir(this.packsDir);
      await fsyncDir(this.indexDir);

      // ---- 阶段 2：新数据已持久化，切换内存索引，再删除旧 pack ----
      for (const w of writers) {
        for (const [cid, loc] of w.chunks.entries()) {
          this.locIndex.set(cid, { pack: w.pack, offset: loc.offset, length: loc.length });
        }
      }
      for (const oldPack of oldPacks) {
        await unlink(this.packFile(oldPack));
        await removeQuiet(this.indexFile(oldPack));
      }
      await fsyncDir(this.packsDir);
      await fsyncDir(this.indexDir);

      stats.packsAfter = (await listDir(this.packsDir)).filter((p) => p.endsWith('.pack')).length;
      stats.pinnedSkipped = pinnedOnly.size; // 仅被进行中下载 pin、而无清单引用的块数
      await removeQuiet(this.gcStateFile);
      await fsyncDir(this.root);
      return stats;
    });
  }
}
