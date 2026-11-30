/**
 * pack 索引的紧凑二进制编解码。
 *
 * 布局（小端）：
 *   magic(4B = 'PIDA') | version(u16) | count(u32)
 *   重复 count 次： id(12B) | offset(u32) | length(u32)
 *
 * 每条记录 20 字节，远小于 JSON 表示；pack 最大 8 MiB、块 512B，
 * 单 pack 至多约 16384 块，u32 偏移足够。
 */
import { CHUNK_ID_BYTES } from './config.js';

const MAGIC = Buffer.from('PIDA');
const VERSION = 1;
const HEADER_LEN = 4 + 2 + 4;
const RECORD_LEN = CHUNK_ID_BYTES + 4 + 4;

export interface IndexEntry {
  id: string;
  offset: number;
  length: number;
}

export function encodeIndex(entries: IndexEntry[]): Buffer {
  const buf = Buffer.alloc(HEADER_LEN + entries.length * RECORD_LEN);
  let p = 0;
  MAGIC.copy(buf, p); p += 4;
  buf.writeUInt16LE(VERSION, p); p += 2;
  buf.writeUInt32LE(entries.length, p); p += 4;
  for (const e of entries) {
    buf.write(e.id, p, 'hex'); p += CHUNK_ID_BYTES;
    buf.writeUInt32LE(e.offset, p); p += 4;
    buf.writeUInt32LE(e.length, p); p += 4;
  }
  return buf;
}

export function decodeIndex(buf: Buffer): IndexEntry[] {
  if (buf.length < HEADER_LEN || !buf.subarray(0, 4).equals(MAGIC)) {
    throw new Error('invalid pack index: bad magic');
  }
  const version = buf.readUInt16LE(4);
  if (version !== VERSION) throw new Error(`unsupported pack index version ${version}`);
  const count = buf.readUInt32LE(6);
  if (buf.length !== HEADER_LEN + count * RECORD_LEN) {
    throw new Error('invalid pack index: length mismatch');
  }
  const out: IndexEntry[] = new Array(count);
  let p = HEADER_LEN;
  for (let i = 0; i < count; i += 1) {
    const id = buf.subarray(p, p + CHUNK_ID_BYTES).toString('hex'); p += CHUNK_ID_BYTES;
    const offset = buf.readUInt32LE(p); p += 4;
    const length = buf.readUInt32LE(p); p += 4;
    out[i] = { id, offset, length };
  }
  return out;
}
