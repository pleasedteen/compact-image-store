/** 测试用极简 HTTP 客户端（基于全局 fetch，零额外依赖）。 */
import { createHash } from 'node:crypto';

export class ApiError extends Error {
  constructor(public readonly status: number, message: string, public readonly body: unknown) {
    super(`HTTP ${status}: ${message}`);
  }
}

async function jsonFetch(url: string, init?: RequestInit): Promise<any> {
  const res = await fetch(url, init);
  const text = await res.text();
  const body = text ? JSON.parse(text) : {};
  if (!res.ok) throw new ApiError(res.status, body?.error ?? res.statusText, body);
  return body;
}

export class Client {
  constructor(public readonly base: string) {}

  createUpload(object: string, size: number, sha256: string | null = null) {
    return jsonFetch(`${this.base}/uploads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ object, size, sha256 }),
    }) as Promise<{ id: string; object: string; size: number }>;
  }

  uploadStatus(id: string) {
    return jsonFetch(`${this.base}/uploads/${id}`) as Promise<{
      confirmed: number; size: number; complete: boolean;
    }>;
  }

  async putSegment(id: string, offset: number, data: Buffer) {
    return jsonFetch(`${this.base}/uploads/${id}/segment?offset=${offset}`, {
      method: 'PUT',
      body: new Uint8Array(data),
    }) as Promise<{ confirmed: number; size: number; duplicated: boolean }>;
  }

  publish(id: string) {
    return jsonFetch(`${this.base}/uploads/${id}/publish`, { method: 'POST' }) as Promise<{
      object: string; version: number; size: number; sha256: string;
    }>;
  }

  async getObject(name: string, version: number | 'latest' = 'latest'): Promise<Buffer> {
    const res = await fetch(`${this.base}/objects/${name.split('/').map(encodeURIComponent).join('/')}?version=${version}`);
    if (!res.ok) {
      const body = await res.text();
      throw new ApiError(res.status, body, body);
    }
    return Buffer.from(await res.arrayBuffer());
  }

  /** 流式 GET，逐块消费（用于慢下载测试），支持注入回调。 */
  async streamObject(
    name: string,
    version: number | 'latest',
    onChunk: (chunk: Buffer, received: number, total: number) => Promise<void> | void,
  ): Promise<{ sha256Header: string | null; bytes: number }> {
    const res = await fetch(`${this.base}/objects/${name.split('/').map(encodeURIComponent).join('/')}?version=${version}`);
    if (!res.ok) throw new ApiError(res.status, await res.text(), null);
    const hash = createHash('sha256');
    let bytes = 0;
    const total = Number(res.headers.get('content-length') ?? 0);
    if (!res.body) throw new Error('no response body');
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      const buf = Buffer.from(chunk);
      hash.update(buf);
      bytes += buf.length;
      await onChunk(buf, bytes, total);
    }
    return { sha256Header: res.headers.get('x-content-sha256'), bytes };
  }

  deleteVersion(name: string, version: number) {
    const enc = name.split('/').map(encodeURIComponent).join('/');
    return jsonFetch(`${this.base}/objects/${enc}/versions/${version}`, { method: 'DELETE' });
  }

  gc() {
    return jsonFetch(`${this.base}/gc`, { method: 'POST' }) as Promise<{
      ok: boolean; scannedChunks: number; reclaimedChunks: number;
      reclaimedBytes: number; liveChunks: number; pinnedSkipped: number;
    }>;
  }

  listObjects() {
    return jsonFetch(`${this.base}/objects`) as Promise<{
      objects: Array<{ object: string; versions: number[] }>;
    }>;
  }
}

export function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}
