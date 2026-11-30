import {
  createHash, type Hash,
} from 'node:crypto';
import { CHUNK_ID_BYTES } from './config.js';

/** 计算块内容 ID（SHA-256 截断后 hex 编码）。 */
export function chunkId(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex').slice(0, CHUNK_ID_BYTES * 2);
}

/** 整个对象字节流的完整 SHA-256（hex）。 */
export class ObjectHasher {
  private readonly h: Hash = createHash('sha256');
  private size = 0;

  update(buf: Buffer): void {
    this.h.update(buf);
    this.size += buf.length;
  }

  digest(): { sha256: string; size: number } {
    return { sha256: this.h.digest('hex'), size: this.size };
  }
}

export function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}
