import {
  appendFileSync,
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { createLogger } from "./logger.ts";
import { serviceLogDir } from "./paths.ts";

const logger = createLogger("serviceLogs");

/** 单个服务日志文件超过该体积时轮转为 .1（只保留一代）。 */
export const SERVICE_LOG_ROTATE_BYTES = 8 * 1024 * 1024;
const TAIL_CHUNK_BYTES = 64 * 1024;

export interface ServiceExitState {
  lastExitCode: number | null;
  exitedAt: string;
}

function logBaseName(serviceId: string): string {
  return serviceId.replace(/[^A-Za-z0-9._-]/g, "_");
}

export function serviceLogPath(serviceId: string): string {
  return join(serviceLogDir(), `${logBaseName(serviceId)}.log`);
}

export function statePathForLog(logFile: string): string {
  return join(dirname(logFile), `${basename(logFile, ".log")}.state.json`);
}

export function readServiceExitState(logFile: string): ServiceExitState | null {
  try {
    const path = statePathForLog(logFile);
    if (!existsSync(path)) return null;
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as Partial<ServiceExitState>;
    if (typeof parsed.exitedAt !== "string") return null;
    return {
      lastExitCode: typeof parsed.lastExitCode === "number" ? parsed.lastExitCode : null,
      exitedAt: parsed.exitedAt,
    };
  } catch {
    return null;
  }
}

export function writeServiceExitState(logFile: string, state: ServiceExitState): void {
  try {
    mkdirSync(dirname(logFile), { recursive: true });
    writeFileSync(statePathForLog(logFile), JSON.stringify(state), "utf-8");
  } catch (cause) {
    logger.warn("写入服务退出状态失败:", logFile, cause);
  }
}

function stamp(): string {
  return new Date().toTimeString().slice(0, 8);
}

/** 追加一条带时间戳的日志行（与监督进程的行格式一致）。 */
export function appendServiceLog(serviceId: string, line: string): void {
  try {
    mkdirSync(serviceLogDir(), { recursive: true });
    appendFileSync(serviceLogPath(serviceId), `[${stamp()}] ${line}\n`, "utf-8");
  } catch (cause) {
    logger.warn("追加服务日志失败:", serviceId, cause);
  }
}

/** 读取日志文件末尾 N 行；文件不存在或读取失败返回空串。 */
export function readLogTail(logFile: string, lines: number): string {
  if (!existsSync(logFile)) return "";
  const wanted = Math.max(1, lines);
  try {
    const fd = openSync(logFile, "r");
    try {
      const size = fstatSync(fd).size;
      const chunks: Buffer[] = [];
      let position = size;
      let newlines = 0;
      while (position > 0 && newlines <= wanted) {
        const readSize = Math.min(TAIL_CHUNK_BYTES, position);
        position -= readSize;
        const buffer = Buffer.allocUnsafe(readSize);
        readSync(fd, buffer, 0, readSize, position);
        chunks.unshift(buffer);
        for (let index = 0; index < readSize; index += 1) {
          if (buffer[index] === 0x0a) newlines += 1;
        }
      }
      const text = Buffer.concat(chunks).toString("utf-8");
      const all = text.split("\n");
      if (all.at(-1) === "") all.pop();
      return all.slice(-wanted).join("\n");
    } finally {
      closeSync(fd);
    }
  } catch (cause) {
    logger.warn("读取服务日志失败:", logFile, cause);
    return "";
  }
}

export function clearServiceLogs(serviceId: string): void {
  const path = serviceLogPath(serviceId);
  if (!existsSync(path)) return;
  writeFileSync(path, "", "utf-8");
}

export function removeServiceLogFiles(serviceId: string): void {
  const logFile = serviceLogPath(serviceId);
  rmSync(logFile, { force: true });
  rmSync(`${logFile}.1`, { force: true });
  rmSync(statePathForLog(logFile), { force: true });
}

export function rotateLogFileIfNeeded(logFile: string): void {
  if (!existsSync(logFile) || statSync(logFile).size <= SERVICE_LOG_ROTATE_BYTES) return;
  const previous = `${logFile}.1`;
  rmSync(previous, { force: true });
  renameSync(logFile, previous);
}
