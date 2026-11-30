/**
 * 本地请求夹具：用真实 HTTP 请求演示完整接口流程，可直接运行。
 *
 * 用法：
 *   先在另一个终端启动服务：npm start
 *   再运行：npm run fixture:requests
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { Client, sha256 } from './lib/client.js';
import { uploadInChunks } from './lib/upload.js';
import { generateFixture } from './generate-fixture.js';
import { UPLOAD_SEGMENT_SIZE } from '../src/config.js';

const base = process.env.BASE_URL ?? 'http://127.0.0.1:4080';
const client = new Client(base);
const tmp = path.resolve(process.cwd(), 'request-fixture-output');

console.log(`目标服务: ${base}\n`);

// 1. 生成夹具
const fx = await generateFixture(tmp);
const v1 = await readFile(fx.v1.file);

// 2. 创建上传会话
const upload = await client.createUpload('demo/team-image', v1.length, fx.v1.sha256);
console.log('POST /uploads            =>', upload);

// 3. 分段上传（同样支持中断续传，这里演示完整上传）
await uploadInChunks((offset, data) => client.putSegment(upload.id, offset, data), v1);
console.log('PUT  /uploads/:id/segment => 全部 512B 分段已确认');

// 4. 查询状态
console.log('GET  /uploads/:id        =>', await client.uploadStatus(upload.id));

// 5. 发布
const manifest = await client.publish(upload.id);
console.log('POST /uploads/:id/publish=>', { version: manifest.version, sha256: manifest.sha256 });

// 6. 读取（latest 与按版本号）
const latest = await client.getObject('demo/team-image', 'latest');
const pinned = await client.getObject('demo/team-image', manifest.version);
console.log('GET  /objects/demo/team-image?version=latest =>', latest.length, '字节, sha256 匹配:', sha256(latest) === fx.v1.sha256);
console.log('GET  /objects/demo/team-image?version=1      =>', pinned.length, '字节, sha256 匹配:', sha256(pinned) === fx.v1.sha256);

// 7. 列表 / 删除 / 回收
console.log('GET  /objects            =>', await client.listObjects());
console.log('DELETE 版本              =>', await client.deleteVersion('demo/team-image', manifest.version));
console.log('POST /gc                 =>', await client.gc());

console.log(`\n请求夹具完成（上传分段 ${UPLOAD_SEGMENT_SIZE} 字节，存储块 512 字节）。`);
