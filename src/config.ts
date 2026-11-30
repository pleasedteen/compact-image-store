import path from 'node:path';

/** 存储层固定内容块大小：512 字节（去重与空间预算的基本单位）。
 *  V2 镜像后半部每个 4 KiB 页改动 1 字节 => 每页有 8 个块变化，
 *  配合内容寻址去重，可在满足 1.7× 空间预算的同时保留简单确定性。 */
export const CHUNK_SIZE = 512;

/** 上传分段大小：64 KiB。与存储块解耦——大段显著减少 fsync 次数，
 *  发布时再切分为 512B 内容块；续传粒度对 16 MiB 镜像仍足够细。 */
export const UPLOAD_SEGMENT_SIZE = 64 * 1024;

/** pack 文件目标大小：8 MiB。内容块顺序追加进 pack，显著减少文件数量与 fsync 次数。 */
export const PACK_SIZE = 8 * 1024 * 1024;

/** 块内容 ID：SHA-256 摘要截断为 12 字节（hex 即 24 字符，96 位）。
 *  对本工作负载（数万块）碰撞概率可忽略，同时显著降低顺序/索引开销。 */
export const CHUNK_ID_BYTES = 12;

export const DATA_DIR = process.env.OBJECT_STORE_DATA
  ? path.resolve(process.env.OBJECT_STORE_DATA)
  : path.resolve(process.cwd(), 'data');

export const PORT = Number(process.env.PORT ?? 4080);
export const HOST = process.env.HOST ?? '127.0.0.1';

/** 故障注入：GC 每删除一个块前等待的毫秒数（仅测试夹具使用）。 */
export const GC_SWEEP_DELAY_MS = Number(process.env.GC_SWEEP_DELAY_MS ?? 0);
