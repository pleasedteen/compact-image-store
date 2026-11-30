import {
  rename, writeFile, open, mkdir, readdir, readFile, rm, stat,
} from 'node:fs/promises';
import path from 'node:path';

/** 确保目录存在（递归创建）。 */
export async function ensureDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
}

/** fsync 一个文件（通过文件句柄 sync）。 */
export async function fsyncFile(file: string): Promise<void> {
  const fh = await open(file, 'r');
  try {
    await fh.sync();
  } finally {
    await fh.close();
  }
}

/** fsync 一个目录，保证该目录内的 rename/unlink/create 元数据落盘。 */
export async function fsyncDir(dir: string): Promise<void> {
  let fh: import('node:fs/promises').FileHandle | undefined;
  try {
    fh = await open(dir, 'r');
    await fh.sync();
  } catch {
    // 某些平台不支持目录 fsync，忽略即可（崩溃一致性在支持的平台上完整生效）
  } finally {
    await fh?.close();
  }
}

/** 原子写文件：写临时文件 -> fsync -> rename -> fsync 父目录。 */
export async function atomicWriteFile(target: string, data: Buffer | string): Promise<void> {
  const dir = path.dirname(target);
  await ensureDir(dir);
  const tmp = path.join(dir, `.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await writeFile(tmp, data);
  await fsyncFile(tmp);
  await rename(tmp, target);
  await fsyncDir(dir);
}

export async function readJsonFile<T>(file: string): Promise<T> {
  return JSON.parse(await readFile(file, 'utf8')) as T;
}

export async function writeJsonFileAtomic(file: string, value: unknown): Promise<void> {
  await atomicWriteFile(file, JSON.stringify(value));
}

/** 列出目录中的条目名（目录不存在时返回空数组）。 */
export async function listDir(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
}

/** 安全删除文件，不存在视为成功。 */
export async function removeQuiet(file: string): Promise<boolean> {
  try {
    await rm(file, { force: true });
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

/** 递归统计目录内所有普通文件的总字节数（按文件长度，不按磁盘块）。 */
export async function totalFileLength(dir: string): Promise<number> {
  let total = 0;
  const walk = async (d: string): Promise<void> => {
    const entries = await listDir(d);
    for (const name of entries) {
      const full = path.join(d, name);
      const st = await stat(full);
      if (st.isDirectory()) {
        await walk(full);
      } else if (st.isFile()) {
        total += st.size;
      }
    }
  };
  await walk(dir);
  return total;
}
