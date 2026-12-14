import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const APP_DATA_DIR_ENV = "RUNE_PROJECTS_APP_DATA_DIR";
const CONFIG_DIR_ENV = "RUNE_PROJECTS_CONFIG_DIR";

/** Rune 客户端的数据目录（Windows 为 %APPDATA%\Rune）：axin.db 与 project_data 所在。 */
export function appDataDir(): string {
  const override = process.env[APP_DATA_DIR_ENV]?.trim();
  if (override) return override;
  if (process.platform === "win32") {
    const appData = process.env.APPDATA?.trim() || join(homedir(), "AppData", "Roaming");
    return join(appData, "Rune");
  }
  if (process.platform === "darwin") {
    return join(homedir(), "Library", "Application Support", "Rune");
  }
  return join(homedir(), ".local", "share", "Rune");
}

export function projectDataDir(projectId: string): string {
  return join(appDataDir(), "project_data", projectId);
}

/** 项目默认工作区根目录：{appData}\.zcode\workspace */
export function workspaceBaseDir(): string {
  return join(appDataDir(), ".zcode", "workspace");
}

/** 运行态目录（~/.rune/.zcode/v2）：服务进程表 x9-microservices-runtime.json 所在。 */
export function configDir(): string {
  const override = process.env[CONFIG_DIR_ENV]?.trim();
  if (override) return override;
  const home = process.env.HOME?.trim() || homedir();
  return join(home, ".rune", ".zcode", "v2");
}

export function serviceLogDir(): string {
  return join(configDir(), "x9-service-logs");
}

/** 构建产物目录（dist）：打包后本文件位于 dist/*.cjs；直接跑源码时退回源码目录。 */
export function distDir(): string {
  if (typeof __dirname !== "undefined") return __dirname;
  return dirname(fileURLToPath(import.meta.url));
}
