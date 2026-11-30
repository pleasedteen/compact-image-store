/**
 * 一条命令完成全部验证：
 *   npm run verify
 *
 * 覆盖：
 *  1. 夹具生成（两版 16 MiB，固定种子 / 前半替换 / 后半逐页改 1 字节）
 *  2. 断点续传（中断 -> 按服务端确认位置续传 -> 重发幂等）
 *  3. 发布前不可见、发布后字节与原始完全一致（latest 与按版本号两种读法）
 *  4. 重启后已确认字节与已发布版本保留
 *  5. 空间预算：单版 <=1.15x、双版 <=1.7x、删除回收后回到单版预算
 *  6. 删除语义：新请求 404，删除前已开始的慢下载完整返回
 *  7. 慢下载期间：同名对象发布新版本；其他对象同时完成回收
 *  8. 回收进行中 SIGKILL（调用故障夹具同进程内逻辑）后重启恢复 + 再次 GC
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { UPLOAD_SEGMENT_SIZE } from '../src/config.js';
import { totalFileLength } from '../src/fsutil.js';
import { Client, sha256, type ApiError } from './lib/client.js';
import { uploadInChunks } from './lib/upload.js';
import { spawnServer } from './lib/server.js';
import { generateFixture } from './generate-fixture.js';
import { runCrashScenario } from './crash-scenario.js';

const OBJECT = 'images/team-image';
const OTHER = 'images/other-image';
const PORT = 4088;
const MiB = 1024 * 1024;

let pass = 0;
function check(label: string, cond: boolean, detail = ''): void {
  if (cond) {
    pass += 1;
    console.log(`  ✓ ${label}${detail ? ` —— ${detail}` : ''}`);
  } else {
    console.error(`  ✗ ${label}${detail ? ` —— ${detail}` : ''}`);
    throw new Error(`断言失败: ${label}`);
  }
}

async function publishFile(client: Client, object: string, buf: Buffer, digest: string): Promise<number> {
  const up = await client.createUpload(object, buf.length, digest);
  await uploadInChunks((off, data) => client.putSegment(up.id, off, data), buf);
  const st = await client.uploadStatus(up.id);
  check('上传会话状态显示完整', st.complete, `confirmed=${st.confirmed}/${st.size}`);
  const m = await client.publish(up.id);
  check('发布返回的大小与摘要正确', m.size === buf.length && m.sha256 === digest);
  return m.version;
}

async function main(): Promise<void> {
  const startedAt = Date.now();
  const root = await mkdtemp(path.join(os.tmpdir(), 'objstore-verify-'));
  const dataDir = path.join(root, 'data');
  console.log(`临时工作目录: ${root}\n`);

  // ---------- 1. 夹具 ----------
  console.log('【1】生成两版 16 MiB 夹具镜像');
  const fx = await generateFixture(path.join(root, 'fixture'));
  const v1 = await readFile(fx.v1.file);
  const v2 = await readFile(fx.v2.file);
  check('夹具大小为 16 MiB', v1.length === 16 * MiB && v2.length === 16 * MiB);
  check('两版 sha256 不同', fx.v1.sha256 !== fx.v2.sha256);
  const manifest = JSON.parse(await readFile(path.join(root, 'fixture/fixture-manifest.json'), 'utf8'));
  console.log(`   512B 块统计: 相同 ${manifest.chunkStats.identicalBetweenVersions} / 不同 ${manifest.chunkStats.differentBetweenVersions}`);

  const server = await spawnServer(dataDir, { port: PORT });
  const client = new Client(server.base);
  const timers: Record<string, number> = {};

  try {
    // ---------- 2. 断点续传 + 发布前不可见 ----------
    console.log('\n【2】v1 上传：中途中断后按服务端确认位置续传，重发同段只计一次');
    const up1 = await client.createUpload(OBJECT, v1.length, fx.v1.sha256);
    let before = await client.uploadStatus(up1.id);
    check('新会话 confirmed=0', before.confirmed === 0);

    const t0 = Date.now();
    const r1 = await uploadInChunks(
      (off, data) => client.putSegment(up1.id, off, data),
      v1,
      { breakAt: Math.floor(v1.length / 2) },
    );
    timers.v1Upload = Date.now() - t0;
    check('发生了一次中断续传', r1.resumptions === 1);
    check('重发的同一段被识别为重复（只计一次）', r1.duplicatePuts >= 1, `duplicatePuts=${r1.duplicatePuts}`);
    const st1 = await client.uploadStatus(up1.id);
    check('续传后 confirmed 到达文件末尾', st1.confirmed === v1.length && st1.complete);

    console.log('\n【3】发布前不可见，发布后两种读法字节一致');
    let invisible = false;
    try {
      await client.getObject(OBJECT, 'latest');
    } catch (err) {
      invisible = (err as ApiError).status === 404;
    }
    check('未发布时 GET 返回 404', invisible);

    const t1 = Date.now();
    const m1 = await client.publish(up1.id);
    timers.v1Publish = Date.now() - t1;
    check('v1 发布为版本 1', m1.version === 1);

    const gotLatest = await client.getObject(OBJECT, 'latest');
    const gotV1 = await client.getObject(OBJECT, 1);
    check('latest 读取字节与原始 v1 完全一致', gotLatest.length === v1.length && sha256(gotLatest) === fx.v1.sha256);
    check('按版本号 1 读取字节完全一致', gotV1.length === v1.length && sha256(gotV1) === fx.v1.sha256);

    // 不存在的上传/对象
    let noUpload = false;
    try { await client.uploadStatus('deadbeefdeadbeefdeadbeefdeadbeef'); }
    catch (err) { noUpload = (err as ApiError).status === 404; }
    check('未知上传会话返回 404', noUpload);
    let noObject = false;
    try { await client.getObject('nope/missing'); }
    catch (err) { noObject = (err as ApiError).status === 404; }
    check('未知对象返回 404', noObject);

    // ---------- 4. 单版空间预算 ----------
    console.log('\n【4】单版空间预算（<= 1.15x 单版大小）');
    const oneVersionBytes = await totalFileLength(dataDir);
    const oneRatio = oneVersionBytes / v1.length;
    console.log(`   数据目录总长度 ${(oneVersionBytes / MiB).toFixed(3)} MiB，占比 ${oneRatio.toFixed(3)}x`);
    check('单版占用 <= 1.15x', oneRatio <= 1.15, `实际 ${oneRatio.toFixed(3)}x`);

    // ---------- 5. 重启保留 ----------
    console.log('\n【5】重启服务：已发布版本可读，未完成上传的已确认字节保留');
    // 用一个独立的小对象（256 KiB，随机内容）验证跨重启续传，避免污染镜像空间核算
    const small = (() => {
      const b = Buffer.alloc(256 * 1024);
      for (let i = 0; i < b.length; i += 1) b[i] = (i * 31 + 7) & 0xff;
      return b;
    })();
    const smallDigest = sha256(small);
    const half = await client.createUpload('images/resume-probe', small.length, smallDigest);
    let sent = 0;
    while (sent < small.length / 2) {
      const r = await client.putSegment(half.id, sent, small.subarray(sent, sent + UPLOAD_SEGMENT_SIZE));
      sent = r.confirmed;
    }
    await server.stop();
    const server2 = await spawnServer(dataDir, { port: PORT });
    const client2 = new Client(server2.base);
    try {
      const halfStatus = await client2.uploadStatus(half.id);
      check('重启后上传会话 confirmed 跨重启保留', halfStatus.confirmed === small.length / 2,
        `confirmed=${halfStatus.confirmed}`);
      // 从中断位置继续传完并发布，验证续传链路
      await uploadInChunks(
        (off, data) => client2.putSegment(half.id, off, data),
        small,
      );
      check('重启后可继续续传至完成', (await client2.uploadStatus(half.id)).complete);
      const halfPub = await client2.publish(half.id);
      check('续传完成后发布的字节与原始一致', halfPub.sha256 === smallDigest);
      const probeRead = await client2.getObject('images/resume-probe', halfPub.version);
      check('续传发布的对象读取字节正确', sha256(probeRead) === smallDigest);

      const afterReboot = await client2.getObject(OBJECT, 1);
      check('重启后 v1 依旧完整可读', sha256(afterReboot) === fx.v1.sha256);
      // 探测对象使命完成，删除并回收，保持后续空间核算只反映团队镜像
      await client2.deleteVersion('images/resume-probe', halfPub.version);
      await client2.gc();
    } finally {
      await server2.stop();
    }

    // ---------- 6. v2 发布 + 双版空间 ----------
    console.log('\n【6】发布 v2（前半全新、后半逐页 1 字节差异）并检查双版空间预算');
    const server3 = await spawnServer(dataDir, { port: PORT });
    const client3 = new Client(server3.base);
    try {
      const t2 = Date.now();
      const v2Version = await publishFile(client3, OBJECT, v2, fx.v2.sha256);
      timers.v2UploadPublish = Date.now() - t2;
      check('v2 发布为版本 2', v2Version === 2);
      check('latest 自动指向 v2', sha256(await client3.getObject(OBJECT, 'latest')) === fx.v2.sha256);
      check('按版本号 1 仍读到原始 v1', sha256(await client3.getObject(OBJECT, 1)) === fx.v1.sha256);

      const twoBytes = await totalFileLength(dataDir);
      const twoRatio = twoBytes / v1.length;
      console.log(`   数据目录总长度 ${(twoBytes / MiB).toFixed(3)} MiB，占单版 ${twoRatio.toFixed(3)}x`);
      check('两版并存占用 <= 1.7x', twoRatio <= 1.7, `实际 ${twoRatio.toFixed(3)}x`);

      // ---------- 7. 删除 + 慢下载 pin ----------
      console.log('\n【7】删除 v1：新请求 404；删除前已开始的慢下载必须完整返回');
      let downloadOk = false;
      let midDownloadVersion = 0;
      let midDownloadReceived = 0;
      const slow = client3.streamObject(OBJECT, 1, async (_chunk, received) => {
        midDownloadReceived = received;
        // 收到约 1/4 数据时删除该版本（无人工延时，靠真实流式节奏触发）
        if (!downloadOk && received > v1.length / 4) {
          downloadOk = true;
          midDownloadVersion = 1;
          const del = await client3.deleteVersion(OBJECT, 1);
          check('删除接口返回成功', del.deleted === true);
        }
      });
      const slowResult = await slow;
      check('删除开始前的慢下载完整返回全部字节', slowResult.bytes === v1.length);
      check('慢下载过程中确实触发了删除', downloadOk && midDownloadVersion === 1,
        `删除时已收到 ${midDownloadReceived} 字节`);
      let gone = false;
      try { await client3.getObject(OBJECT, 1); }
      catch (err) { gone = (err as ApiError).status === 404; }
      check('删除后新请求读取 v1 返回 404', gone);
      check('删除后 latest 仍为 v2 且字节正确', sha256(await client3.getObject(OBJECT, 'latest')) === fx.v2.sha256);

      // ---------- 8. 慢下载期间：同名发新版 + 其他对象回收 ----------
      console.log('\n【8】慢下载 v2 期间：同名对象发布 v3，另一个对象同时完成回收');
      // “其他对象”使用独立随机内容，确保删除后其块是真正无人引用的垃圾
      const otherBuf = (() => {
        const b = Buffer.alloc(2 * MiB);
        let x = 0x9e3779b9;
        for (let i = 0; i + 4 <= b.length; i += 4) {
          x = (x + 0x6D2B79F5) | 0;
          let t = Math.imul(x ^ (x >>> 15), 1 | x);
          t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
          b.writeUInt32LE((t ^ (t >>> 14)) >>> 0, i);
        }
        return b;
      })();
      const otherDigest = sha256(otherBuf);
      const otherVersion = await publishFile(client3, OTHER, otherBuf, otherDigest);
      await client3.deleteVersion(OTHER, otherVersion);

      let publishedDuringSlow = false;
      let otherGcDuringSlow = false;
      const slow2 = client3.streamObject(OBJECT, 2, async (_chunk, received) => {
        if (!publishedDuringSlow && received > v2.length / 3) {
          publishedDuringSlow = true;
          // 同名对象发布新版本（用 v1 的字节造 v3，内容不同即可）
          const up = await client3.createUpload(OBJECT, v1.length, fx.v1.sha256);
          await uploadInChunks((off, data) => client3.putSegment(up.id, off, data), v1);
          const m = await client3.publish(up.id);
          check('慢下载期间同名对象发布新版本成功', m.version === 3);
          // 其他对象的回收同时完成
          const gc = await client3.gc();
          otherGcDuringSlow = gc.reclaimedChunks > 0;
          check('慢下载期间其他对象回收完成', otherGcDuringSlow,
            `释放 ${gc.reclaimedChunks} 块 / ${(gc.reclaimedBytes / MiB).toFixed(2)} MiB`);
        }
      });
      const slow2Result = await slow2;
      check('进行中的 v2 下载字节不受并发发布影响', slow2Result.bytes === v2.length);
      check('v2 下载内容与原始字节一致', slow2Result.sha256Header === fx.v2.sha256);
      check('latest 已切换到新发布的 v3', sha256(await client3.getObject(OBJECT, 'latest')) === fx.v1.sha256);
      check('按版本号 2 仍可读取 v2 原始字节', sha256(await client3.getObject(OBJECT, 2)) === fx.v2.sha256);

      // ---------- 9. 回收后空间回到单版预算 ----------
      console.log('\n【9】完成全部回收，空间回到单版预算（<= 1.15x）');
      // 删除 v2，只留 v3
      await client3.deleteVersion(OBJECT, 2);
      const finalGc = await client3.gc();
      console.log(`   GC: 扫描 ${finalGc.scannedChunks}，释放 ${finalGc.reclaimedChunks} 块 / ${(finalGc.reclaimedBytes / MiB).toFixed(2)} MiB，pin 跳过 ${finalGc.pinnedSkipped}`);
      const finalBytes = await totalFileLength(dataDir);
      const finalRatio = finalBytes / v1.length;
      console.log(`   数据目录总长度 ${(finalBytes / MiB).toFixed(3)} MiB，占单版 ${finalRatio.toFixed(3)}x`);
      check('仅保留一个版本时占用 <= 1.15x', finalRatio <= 1.15, `实际 ${finalRatio.toFixed(3)}x`);
      check('存活版本 v3 读取字节正确', sha256(await client3.getObject(OBJECT, 3)) === fx.v1.sha256);
      const listing = await client3.listObjects();
      check('对象列表只反映现存版本', listing.objects.every((o) => o.versions.length > 0));
    } finally {
      await server3.stop();
    }

    // ---------- 10. 崩溃恢复（GC 中途 SIGKILL） ----------
    console.log('\n【10】回收进行中 SIGKILL，重启后未删版本可读且可再次完成回收');
    await runCrashScenario(path.join(root, 'crash'), PORT + 1);

  } finally {
    if (server.process.exitCode === null) await server.stop().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }

  const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
  console.log(`\n计时：v1 上传 ${timers.v1Upload}ms / 发布 ${timers.v1Publish}ms / v2 上传+发布 ${timers.v2UploadPublish}ms`);
  console.log(`\n全部 ${pass} 项断言通过 ✅ 总耗时 ${elapsed}s（限制 80s）`);
  if (Number(elapsed) > 80) throw new Error('验证超过 80 秒限制');
}

main().catch((err) => {
  console.error('\n验证失败 ❌', err);
  process.exit(1);
});
