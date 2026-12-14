import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const DATA_DIR_ENV = "RUNE_PROJECTS_DATA_DIR";
const CONFIG_FILE = "config.json";

interface DataConfig {
  dataDir?: unknown;
}

function platformDefaultRoot(): string {
  if (process.platform === "win32") {
    const appData = process.env.APPDATA?.trim() || join(homedir(), "AppData", "Roaming");
    return join(appData, "rune-projects");
  }
  if (process.platform === "darwin") {
    return join(homedir(), "Library", "Application Support", "rune-projects");
  }
  const xdgData = process.env.XDG_DATA_HOME?.trim() || join(homedir(), ".local", "share");
  return join(xdgData, "rune-projects");
}

/**
 * 重定位配置只在平台默认根目录找一处：根被重定位后不再级联读新根里的 config.json（防链式跳转）。
 */
function configuredRoot(): string | null {
  try {
    const file = join(platformDefaultRoot(), CONFIG_FILE);
    if (!existsSync(file)) return null;
    const parsed = JSON.parse(readFileSync(file, "utf-8")) as DataConfig;
    return typeof parsed.dataDir === "string" && parsed.dataDir.trim().length > 0 ? parsed.dataDir.trim() : null;
  } catch {
    return null;
  }
}

/** 数据根：RUNE_PROJECTS_DATA_DIR > 平台默认根下 config.json 的 dataDir > 平台默认根。 */
export function dataRoot(): string {
  return process.env[DATA_DIR_ENV]?.trim() || configuredRoot() || platformDefaultRoot();
}

/** 业务数据目录：数据库与 project_data 所在。 */
export function dataDir(): string {
  return join(dataRoot(), "data");
}

export function databasePath(): string {
  return join(dataDir(), "rune-projects.db");
}

export function projectDataDir(projectId: string): string {
  return join(dataDir(), "project_data", projectId);
}

/** 项目默认工作区根目录：未设置 rootPath 的项目自动分配 {root}\workspace\<项目名>。 */
export function workspaceBaseDir(): string {
  return join(dataRoot(), "workspace");
}

/** 运行态目录：服务进程表、服务日志、拉起端点所在。 */
export function runtimeDir(): string {
  return join(dataRoot(), "runtime");
}

export function serviceLogDir(): string {
  return join(runtimeDir(), "service-logs");
}

/** 运行时服务进程表（谁在跑、pid、归属）。 */
export function servicesRuntimeFile(): string {
  return join(runtimeDir(), "services-runtime.json");
}

/** 扩展宿主拉起端点（pid/port/token）。 */
export function launchEndpointFile(): string {
  return join(runtimeDir(), "launch-endpoint.json");
}

/** 构建产物目录（dist）：打包后本文件位于 dist/*.cjs；直接跑源码时退回源码目录。 */
export function distDir(): string {
  if (typeof __dirname !== "undefined") return __dirname;
  return dirname(fileURLToPath(import.meta.url));
}
