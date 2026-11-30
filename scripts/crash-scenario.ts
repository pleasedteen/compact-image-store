/**
 * 崩溃恢复场景（verify 与独立故障夹具共用）：
 * 发布两版 -> 删除旧版 -> GC sweep 中途 SIGKILL -> 重启校验 -> 再次 GC 完成回收。
 */
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { spawnServer } from './lib/server.js';
import { Client, sha256, type ApiError } from './lib/client.js';
import { uploadInChunks } from './lib/upload.js';
import { generateFixture } from './generate-fixture.js';
import { totalFileLength } from '../src/fsutil.js';

const OBJECT = 'images/team-image';
/** 故障注入延迟（首个 gc-pack 创建后等待），提供可靠的 SIGKILL 窗口。 */
const SWEEP_DELAY_MS = 800;
/** gc-pack 出现后再等多久才强杀（落在注入延迟窗口内）。 */
const KILL_AFTER_GCPACK_MS = 400;

async function waitForGcPhase(dataDir: string, phase: 'mark' | 'sweep', timeoutMs = 20000): Promise<void> {
  const file = path.join(dataDir, 'gc-state.json');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const state = JSON.parse(await readFile(file, 'utf8'));
      if (state.phase === phase) return;
    } catch {
      // 文件尚未出现或正在原子替换，继续轮询
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`等待 GC 阶段 ${phase} 超时`);
}

/** 轮询直到至少出现一个 gc- pack（证明回收已开始把存活块写入新 pack）。 */
async function waitForGcPack(dataDir: string, timeoutMs = 20000): Promise<string[]> {
  const packsDir = path.join(dataDir, 'packs');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const packs = (await readdir(packsDir)).filter((p) => p.startsWith('gc-'));
    if (packs.length > 0) return packs;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('等待 gc-pack 出现超时');
}

export async function runCrashScenario(root: string, port: number): Promise<void> {
  const dataDir = path.join(root, 'data');
  const fx = await generateFixture(path.join(root, 'fixture'));
  const v1 = await readFile(fx.v1.file);
  const v2 = await readFile(fx.v2.file);

  const server = await spawnServer(dataDir, {
    port,
    env: { GC_SWEEP_DELAY_MS: String(SWEEP_DELAY_MS) },
  });
  const client = new Client(server.base);
  let before = 0;
  try {
    for (const [tag, buf, digest] of [['v1', v1, fx.v1.sha256], ['v2', v2, fx.v2.sha256]] as const) {
      const up = await client.createUpload(OBJECT, buf.length, digest);
      await uploadInChunks((off, data) => client.putSegment(up.id, off, data), buf);
      await client.publish(up.id);
      console.log(`   已发布 ${tag}`);
    }
    before = await totalFileLength(dataDir);
    await client.deleteVersion(OBJECT, 1);
    // 后台触发 GC；立即挂上 catch，避免 SIGKILL 断开连接时产生未处理 rejection
    const gcPromise = client.gc().catch((err) => {
      console.log('   （GC 连接随 SIGKILL 断开，属预期行为）');
      return err;
    });
    await waitForGcPhase(dataDir, 'sweep');
    // 等首个 gc-pack 出现（回收已实际开始），再在注入延迟窗口内 SIGKILL
    const gcPacks = await waitForGcPack(dataDir);
    await new Promise((r) => setTimeout(r, KILL_AFTER_GCPACK_MS));
    const oldStillThere = (await readdir(path.join(dataDir, 'packs')))
      .filter((p) => !p.startsWith('gc-')).length;
    console.log(`   回收进行中（gc-pack=${gcPacks.length} 个，旧 pack 仍有 ${oldStillThere} 个），SIGKILL 强制终止`);
    if (oldStillThere === 0) throw new Error('SIGKILL 前旧 pack 已全部删除，未命中回收中途');
    await server.stop('SIGKILL');
    await gcPromise;
  } finally {
    if (server.process.exitCode === null) await server.stop('SIGKILL').catch(() => undefined);
  }

  // 等待被 SIGKILL 的进程完全退出、端口释放，再在同端口重启
  await new Promise((r) => setTimeout(r, 600));
  const server2 = await spawnServer(dataDir, { port });
  const client2 = new Client(server2.base);
  try {
    const gotV2 = await client2.getObject(OBJECT, 'latest');
    if (gotV2.length !== v2.length || sha256(gotV2) !== fx.v2.sha256) {
      throw new Error('崩溃后未删除版本字节不一致');
    }
    console.log('   ✓ 重启后未删除的 v2 完整可读（字节一致）');

    let deletedGone = false;
    try {
      await client2.getObject(OBJECT, 1);
    } catch (err) {
      deletedGone = (err as ApiError).status === 404;
    }
    if (!deletedGone) throw new Error('已删除版本重启后仍可读');
    console.log('   ✓ 已删除的 v1 重启后仍为 404');

    const stats = await client2.gc();
    const after = await totalFileLength(dataDir);
    if (sha256(await client2.getObject(OBJECT, 2)) !== fx.v2.sha256) {
      throw new Error('二次 GC 后存活版本损坏');
    }
    console.log(`   ✓ 再次 GC 完成：再释放 ${stats.reclaimedChunks} 块，目录 ${(before / 1048576).toFixed(2)} -> ${(after / 1048576).toFixed(2)} MiB`);
  } finally {
    await server2.stop();
  }
}
