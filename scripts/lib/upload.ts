import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { UPLOAD_SEGMENT_SIZE } from '../../src/config.js';

/** 以上传分段（64 KiB）上传整个缓冲区，可在中途模拟中断后从服务端确认位置续传。 */
export async function uploadInChunks(
  put: (offset: number, data: Buffer) => Promise<{ confirmed: number; duplicated: boolean }>,
  data: Buffer,
  opts: { breakAt?: number } = {},
): Promise<{ segments: number; resumptions: number; duplicatePuts: number }> {
  const total = data.length;
  let offset = 0;
  let segments = 0;
  let resumptions = 0;
  let duplicatePuts = 0;
  let broken = false;

  while (offset < total) {
    const part = data.subarray(offset, Math.min(offset + UPLOAD_SEGMENT_SIZE, total));

    // 模拟上传中断：重发上一已确认段验证幂等，然后从服务端 confirmed 位置续传
    if (!broken && opts.breakAt !== undefined && offset >= opts.breakAt) {
      broken = true;
      resumptions += 1;
      const retryOffset = Math.max(0, offset - UPLOAD_SEGMENT_SIZE);
      const retry = data.subarray(retryOffset, Math.min(retryOffset + UPLOAD_SEGMENT_SIZE, total));
      const r = await put(retryOffset, retry);
      if (r.duplicated) duplicatePuts += 1;
      offset = r.confirmed;
      continue;
    }

    const r = await put(offset, part);
    if (r.duplicated) duplicatePuts += 1;
    segments += 1;
    offset = r.confirmed;
  }
  return { segments, resumptions, duplicatePuts };
}

export async function sha256File(file: string): Promise<string> {
  const h = createHash('sha256');
  h.update(await readFile(file));
  return h.digest('hex');
}
