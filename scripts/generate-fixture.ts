import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { CHUNK_SIZE } from '../src/config.js';

/**
 * 项目自带夹具：生成两版各 16 MiB 的二进制镜像。
 *
 *  - 第一版 images/v1.bin：固定种子的伪随机字节；
 *  - 第二版 images/v2.bin：
 *      * 前半部（8 MiB）用新种子的伪随机字节整体替换；
 *      * 后半部在 v1 字节基础上，每个 4 KiB 页改动 1 个字节（每页偏移 0 处异或 0xFF）。
 *
 * 用法：tsx scripts/generate-fixture.ts [输出目录]
 */

const SIZE = 16 * 1024 * 1024; // 16 MiB
const HALF = SIZE / 2;
const PAGE = 4096;

/** 确定性伪随机数发生器（mulberry32），同一种子产出同一字节流。 */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomBytes(seed: number, size: number): Buffer {
  const rnd = mulberry32(seed);
  const buf = Buffer.allocUnsafe(size);
  // 每次生成 4 个随机字节，速度远快于逐字节
  let i = 0;
  for (; i + 4 <= size; i += 4) {
    buf.writeUInt32LE(Math.floor(rnd() * 0x100000000), i);
  }
  for (; i < size; i += 1) buf[i] = Math.floor(rnd() * 256);
  return buf;
}

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

export interface FixtureInfo {
  dir: string;
  size: number;
  v1: { file: string; sha256: string; seed: number };
  v2: { file: string; sha256: string; firstHalfSeed: number };
  chunkSize: number;
}

export async function generateFixture(outDir: string): Promise<FixtureInfo> {
  const imagesDir = path.join(outDir, 'images');
  await mkdir(imagesDir, { recursive: true });

  const v1 = randomBytes(20261129, SIZE);
  const v1File = path.join(imagesDir, 'v1.bin');
  await writeFile(v1File, v1);

  const v2 = Buffer.from(v1);
  // 前半部：新种子整体替换
  randomBytes(20261130, HALF).copy(v2, 0, 0, HALF);
  // 后半部：每个 4 KiB 页改动 1 个字节（页首异或 0xFF）
  let changedPages = 0;
  for (let off = HALF; off < SIZE; off += PAGE) {
    v2[off] = v2[off]! ^ 0xff;
    changedPages += 1;
  }
  const v2File = path.join(imagesDir, 'v2.bin');
  await writeFile(v2File, v2);

  // 自检：统计两版相同/不同的 512B 块
  let sameChunks = 0;
  let diffChunks = 0;
  for (let off = 0; off < SIZE; off += CHUNK_SIZE) {
    if (v1.subarray(off, off + CHUNK_SIZE).equals(v2.subarray(off, off + CHUNK_SIZE))) {
      sameChunks += 1;
    } else {
      diffChunks += 1;
    }
  }

  const info: FixtureInfo = {
    dir: outDir,
    size: SIZE,
    v1: { file: v1File, sha256: sha256(v1), seed: 20261129 },
    v2: { file: v2File, sha256: sha256(v2), firstHalfSeed: 20261130 },
    chunkSize: CHUNK_SIZE,
  };

  await writeFile(path.join(outDir, 'fixture-manifest.json'), JSON.stringify({
    ...info,
    secondHalfChangedPages: changedPages,
    chunkStats: {
      total: SIZE / CHUNK_SIZE,
      identicalBetweenVersions: sameChunks,
      differentBetweenVersions: diffChunks,
    },
  }, null, 2));

  return info;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const outDir = path.resolve(process.argv[2] ?? path.join(process.cwd(), 'fixture-output'));
  const info = await generateFixture(outDir);
  console.log(`夹具已生成：${outDir}`);
  console.log(`  v1: ${info.v1.file}  sha256=${info.v1.sha256}`);
  console.log(`  v2: ${info.v2.file}  sha256=${info.v2.sha256}`);
}
