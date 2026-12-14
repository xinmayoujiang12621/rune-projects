import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface IsolatedDirs {
  appDataDir: string;
  configDir: string;
  restore(): Promise<void>;
}

const KEYS = ["RUNE_PROJECTS_APP_DATA_DIR", "RUNE_PROJECTS_CONFIG_DIR"] as const;

/**
 * 把插件的数据目录重定向到临时目录，测试绝不触碰 %APPDATA%\Rune 与 ~/.rune 下的真实数据。
 * 注意 openDb() 按进程缓存句柄：需要 SQLite 的测试文件只在文件级调用一次。
 */
export async function useIsolatedDataDirs(prefix: string): Promise<IsolatedDirs> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const previous = KEYS.map((key) => process.env[key]);
  process.env.RUNE_PROJECTS_APP_DATA_DIR = join(root, "appdata");
  process.env.RUNE_PROJECTS_CONFIG_DIR = join(root, "config");
  return {
    appDataDir: join(root, "appdata"),
    configDir: join(root, "config"),
    restore: async () => {
      KEYS.forEach((key, index) => {
        const value = previous[index];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      });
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
