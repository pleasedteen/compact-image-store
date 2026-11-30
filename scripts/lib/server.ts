import { spawn, type ChildProcess } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_ENTRY = path.resolve(__dirname, '../../src/server.ts');

export interface SpawnedServer {
  process: ChildProcess;
  port: number;
  base: string;
  stop: (signal?: NodeJS.Signals) => Promise<number | null>;
}

/** 以独立子进程启动服务（故障夹具需要能真正 kill -9）。 */
export async function spawnServer(
  dataDir: string,
  opts: { port?: number; env?: Record<string, string> } = {},
): Promise<SpawnedServer> {
  const port = opts.port ?? 4080;
  const child = spawn(process.execPath, [
    '--import', 'tsx', SERVER_ENTRY,
  ], {
    env: {
      ...process.env,
      OBJECT_STORE_DATA: dataDir,
      PORT: String(port),
      HOST: '127.0.0.1',
      ...opts.env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stderr = '';
  child.stderr?.on('data', (d: Buffer) => { stderr += d.toString(); });

  await waitForListening(child, port, 20000, () => stderr);

  let stopped: Promise<number | null> | null = null;
  const stop = (signal: NodeJS.Signals = 'SIGTERM'): Promise<number | null> => {
    if (stopped) return stopped;
    stopped = new Promise<number | null>((resolve) => {
      // 进程可能已退出（如外部 SIGKILL），直接返回其退出码
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve(child.exitCode);
        return;
      }
      child.once('exit', (code) => resolve(code));
      child.kill(signal);
      setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }, 5000).unref();
    });
    return stopped;
  };

  return { process: child, port, base: `http://127.0.0.1:${port}`, stop };
}

async function waitForListening(
  child: ChildProcess,
  port: number,
  timeoutMs: number,
  getStderr: () => string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await new Promise<boolean>((resolve) => {
      const sock = net.connect(port, '127.0.0.1');
      sock.once('connect', () => { sock.destroy(); resolve(true); });
      sock.once('error', () => resolve(false));
    });
    if (ok) return;
    if (child.exitCode !== null) {
      throw new Error(`server exited early (${child.exitCode}): ${getStderr()}`);
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`server on port ${port} did not start in time: ${getStderr()}`);
}
