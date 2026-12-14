import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface IsolatedDirs {
  dataRoot: string;
  restore(): Promise<void>;
}

const KEY = "RUNE_PROJECTS_DATA_DIR";

/**
 * 把插件的数据根重定向到临时目录，测试绝不触碰平台默认数据目录下的真实数据。
 * 注意 openDb() 按进程缓存句柄：需要 SQLite 的测试文件只在文件级调用一次。
 */
export async function useIsolatedDataDirs(prefix: string): Promise<IsolatedDirs> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const previous = process.env[KEY];
  process.env[KEY] = root;
  return {
    dataRoot: root,
    restore: async () => {
      if (previous === undefined) delete process.env[KEY];
      else process.env[KEY] = previous;
      await rm(root, { recursive: true, force: true });
    },
  };
}

export async function waitFor(
  condition: () => boolean | Promise<boolean>,
  timeoutMs: number,
  message: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`等待超时：${message}`);
}
