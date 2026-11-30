import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { HOST, PORT, DATA_DIR } from './config.js';
import { Store, HttpError } from './store.js';

const MAX_JSON_BODY = 1 * 1024 * 1024; // 1 MiB
const MAX_BINARY_BODY = 20 * 1024 * 1024; // 20 MiB（夹具单块最大 16 MiB）

function sendJson(res: http.ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readBody(req: http.IncomingMessage, max: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > max) {
        reject(new HttpError(413, 'request body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJsonBody(req: http.IncomingMessage): Promise<any> {
  const raw = await readBody(req, MAX_JSON_BODY);
  if (raw.length === 0) return {};
  try {
    return JSON.parse(raw.toString('utf8'));
  } catch {
    throw new HttpError(400, 'invalid JSON body');
  }
}

export async function createServer(dataDir: string = DATA_DIR): Promise<{
  server: http.Server;
  store: Store;
  port: number;
}> {
  const store = new Store(dataDir);
  await store.init();

  const server = http.createServer((req, res) => {
    handle(req, res, store).catch((err: unknown) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (err instanceof HttpError) {
        sendJson(res, err.status, { error: err.message });
      } else {
        console.error('unhandled error:', err);
        sendJson(res, 500, { error: 'internal server error' });
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(PORT, HOST, () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return { server, store, port };
}

async function handle(req: http.IncomingMessage, res: http.ServerResponse, store: Store): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const parts = url.pathname.split('/').filter(Boolean);
  const method = req.method ?? 'GET';

  // GET / —— 健康检查与接口索引
  if (parts.length === 0 && method === 'GET') {
    sendJson(res, 200, {
      service: 'local-object-store',
      endpoints: [
        'POST   /uploads',
        'PUT    /uploads/:id/segment?offset=N',
        'GET    /uploads/:id',
        'POST   /uploads/:id/publish',
        'GET    /objects/:name?version=latest|N',
        'DELETE /objects/:name/versions/:v',
        'POST   /gc',
        'GET    /objects',
      ],
    });
    return;
  }

  // GET /objects —— 列出所有对象与版本
  if (parts.length === 1 && parts[0] === 'objects' && method === 'GET') {
    sendJson(res, 200, { objects: await store.listObjects() });
    return;
  }

  // POST /gc —— 触发回收
  if (parts.length === 1 && parts[0] === 'gc' && method === 'POST') {
    const stats = await store.gc();
    sendJson(res, 200, { ok: true, ...stats });
    return;
  }

  // /uploads/... 路由
  if (parts[0] === 'uploads') {
    // POST /uploads
    if (parts.length === 1 && method === 'POST') {
      const body = await readJsonBody(req);
      const meta = await store.createUpload(String(body.object ?? ''), Number(body.size), body.sha256 ?? null);
      sendJson(res, 201, meta);
      return;
    }
    if (parts.length === 2) {
      const [, id] = parts;
      // GET /uploads/:id —— 查询续传位置
      if (method === 'GET') {
        sendJson(res, 200, await store.uploadStatus(id!));
        return;
      }
    }
    if (parts.length === 3) {
      const [, id, action] = parts;
      // PUT /uploads/:id/segment?offset=N
      if (action === 'segment' && method === 'PUT') {
        const offset = Number(url.searchParams.get('offset') ?? 'NaN');
        const data = await readBody(req, MAX_BINARY_BODY);
        const result = await store.putSegment(id!, offset, data);
        sendJson(res, 200, result);
        return;
      }
      // POST /uploads/:id/publish
      if (action === 'publish' && method === 'POST') {
        const manifest = await store.publishUpload(id!);
        sendJson(res, 201, manifest);
        return;
      }
    }
  }

  // /objects/:name... 路由（对象名可含斜杠，贪婪匹配中间各段）
  if (parts[0] === 'objects' && parts.length >= 2) {
    // DELETE /objects/:name/versions/:v
    if (parts[parts.length - 2] === 'versions' && method === 'DELETE') {
      const version = Number(parts[parts.length - 1]);
      const name = parts.slice(1, -2).join('/');
      if (!Number.isInteger(version) || version <= 0) throw new HttpError(400, 'invalid version');
      const result = await store.deleteVersion(name, version);
      if (!result.deleted) throw new HttpError(404, `version ${version} not found`);
      sendJson(res, 200, { ok: true, object: name, version, deleted: true });
      return;
    }

    // GET /objects/:name?version=latest|N
    if (method === 'GET') {
      const name = parts.slice(1).join('/');
      const vParam = url.searchParams.get('version') ?? 'latest';
      const version = vParam === 'latest' ? 'latest' : Number(vParam);
      if (version !== 'latest' && (!Number.isInteger(version) || version <= 0)) {
        throw new HttpError(400, 'version must be "latest" or a positive integer');
      }

      const { manifest, release } = await store.openVersion(name, version);
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': manifest.size,
        'x-object': encodeURIComponent(manifest.object),
        'x-version': String(manifest.version),
        'x-content-sha256': manifest.sha256,
      });
      try {
        for await (const chunk of store.readChunks(manifest)) {
          const ok = res.write(chunk);
          if (!ok) await new Promise<void>((r) => res.once('drain', r));
        }
        res.end();
      } finally {
        release();
      }
      return;
    }
  }

  throw new HttpError(404, `no route for ${method} ${url.pathname}`);
}

// 直接运行时启动服务
if (import.meta.url === `file://${process.argv[1]}`) {
  createServer()
    .then(({ port }) => {
      console.log(`object store listening on http://${HOST}:${port}`);
      console.log(`data directory: ${DATA_DIR}`);
    })
    .catch((err) => {
      console.error('failed to start:', err);
      process.exit(1);
    });

  const shutdown = (sig: string) => {
    console.log(`\nreceived ${sig}, shutting down...`);
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}
