/**
 * 独立故障夹具：回收进行中强制终止进程（SIGKILL），验证重启恢复与再次回收。
 *
 * 用法：npm run crash [-- 数据目录]
 */
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { runCrashScenario } from './crash-scenario.js';

const root = path.resolve(process.argv[2] ?? path.join(process.cwd(), 'crash-run'));

await rm(root, { recursive: true, force: true });
await runCrashScenario(root, 4181);
console.log('\n故障夹具全部通过 ✅');
