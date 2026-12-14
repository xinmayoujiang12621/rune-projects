import { readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteTextFile, withFileLock } from "./fileLock.ts";
import { configDir } from "./paths.ts";

/**
 * 服务进程表：{pid, ownerPid, startedAt} 落在共享磁盘文件上，配合 OS 存活探测推导状态，
 * 插件的 MCP 进程、面板与 Rune 客户端进程间互见；start/stop 全程持文件锁。
 */

const SERVICE_RUNTIME_FILE = "x9-microservices-runtime.json";
/** pid=0 表示「启动中」占位；超过该时限仍无真实 pid，视为启动方异常退出，允许重新启动。 */
export const SERVICE_STARTING_RECORD_TTL_MS = 60_000;

export interface ServiceRuntimeRecord {
  /** 服务监督进程 pid；0 = 启动中占位。 */
  pid: number;
  /** 拉起该服务的属主进程 pid（孤儿记录的归属判据）。 */
  ownerPid: number;
  startedAt: string;
  serviceId: string;
  projectId: string;
}

export type ServiceRuntimeStore = Record<string, ServiceRuntimeRecord>;

export function serviceRuntimeFilePath(): string {
  return join(configDir(), SERVICE_RUNTIME_FILE);
}

export function loadServiceRuntimeStore(filePath: string = serviceRuntimeFilePath()): ServiceRuntimeStore {
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf-8")) as { services?: ServiceRuntimeStore };
    return parsed.services && typeof parsed.services === "object" ? parsed.services : {};
  } catch {
    return {};
  }
}

export async function saveServiceRuntimeStore(
  services: ServiceRuntimeStore,
  filePath: string = serviceRuntimeFilePath(),
): Promise<void> {
  await atomicWriteTextFile(filePath, `${JSON.stringify({ services }, null, 2)}\n`);
}

/** 锁内的 read-modify-write；mutate 抛错时不落盘。 */
export async function mutateServiceRuntimeRecords<T>(
  mutate: (records: ServiceRuntimeStore) => T | Promise<T>,
  filePath: string = serviceRuntimeFilePath(),
): Promise<T> {
  return withFileLock(filePath, async () => {
    const records = loadServiceRuntimeStore(filePath);
    const result = await mutate(records);
    await saveServiceRuntimeStore(records, filePath);
    return result;
  });
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM = 进程存在但无权限发信号，按存活处理。
    return (error as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

/**
 * 纯函数：由磁盘记录推导运行状态。
 * pid 存活 → running；pid=0 且记录尚新 → starting；pid 已死或占位超时 → stopped。
 */
export function evaluateRuntimeRecord(
  record: ServiceRuntimeRecord | undefined,
  now: number = Date.now(),
): "running" | "starting" | "stopped" {
  if (!record) return "stopped";
  if (record.pid > 0) return isPidAlive(record.pid) ? "running" : "stopped";
  const startedAtMs = Date.parse(record.startedAt);
  return Number.isFinite(startedAtMs) && now - startedAtMs < SERVICE_STARTING_RECORD_TTL_MS
    ? "starting"
    : "stopped";
}
