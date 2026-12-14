import { mkdir, readFile, readdir, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import type { Stats } from "node:fs";
import { basename, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

/**
 * 跨进程文件锁。锁协议必须与 Rune 客户端的 @zcode/shared/node 实现保持一致
 * （`<file>.lock/` 目录 + `owner-<pid>-<时间戳>-<随机数>.json`），两端才能对同一份
 * microservices.json / service_groups.json / 运行时进程表互斥。
 */

const MAX_LOCK_METADATA_CLOCK_SKEW_MS = 5 * 60_000;
const DEFAULT_LOCK_RETRY_DELAYS_MS = [25, 50, 100, 200, 400] as const;
const DEFAULT_LOCK_OWNERLESS_GRACE_MS = 100;
const DEFAULT_LOCK_MAX_WAIT_MS = 8_000;
const DEFAULT_RENAME_RETRY_DELAYS_MS = [50, 100, 200, 400, 800] as const;
const LOCK_TIMEOUT_ERROR_CODE = "RUNE_PROJECTS_FILE_LOCK_TIMEOUT";
const processFileLockTails = new Map<string, Promise<void>>();

export interface FileLockOptions {
  lockRetryDelaysMs?: readonly number[];
  lockOwnerlessGraceMs?: number;
  lockMaxWaitMs?: number;
}

type ObserveLockInstance = (lockPath: string, lockStat: Stats, observedAt: number) => number;

function getErrorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return undefined;
  }
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

function isFileExistsError(error: unknown): boolean {
  return getErrorCode(error) === "EEXIST";
}

interface FileLockMetadata {
  createdAt: number | null;
  pid: number | null;
}

function parseLockTimestamp(value: unknown, observedAt: number): number | null {
  return typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= observedAt + MAX_LOCK_METADATA_CLOCK_SKEW_MS
    ? value
    : null;
}

function parseLockMetadata(raw: string, observedAt: number): FileLockMetadata {
  try {
    const parsed = JSON.parse(raw) as { createdAt?: unknown; pid?: unknown };
    return {
      createdAt: parseLockTimestamp(parsed.createdAt, observedAt),
      pid:
        typeof parsed.pid === "number" && Number.isSafeInteger(parsed.pid) && parsed.pid > 0
          ? parsed.pid
          : null,
    };
  } catch {
    return { createdAt: null, pid: null };
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return getErrorCode(error) !== "ESRCH";
  }
}

function createLockInstanceObserver(): ObserveLockInstance {
  const observations = new Map<string, { firstObservedAt: number; identity: string }>();
  return (lockPath, lockStat, observedAt) => {
    const identity = [lockStat.dev, lockStat.ino, lockStat.birthtimeMs, lockStat.mtimeMs].join(":");
    const previous = observations.get(lockPath);
    if (previous?.identity === identity) {
      return previous.firstObservedAt;
    }
    observations.set(lockPath, { firstObservedAt: observedAt, identity });
    return observedAt;
  };
}

interface LockRemovalAttempt {
  removed: boolean;
  error?: unknown;
}

async function isOwnerFileReclaimable(
  ownerFile: string,
  ownerlessGraceMs: number,
  observeLockInstance: ObserveLockInstance,
): Promise<boolean> {
  const observedAt = Date.now();
  const raw = await readFile(ownerFile, "utf-8");
  const metadata = parseLockMetadata(raw, observedAt);
  let createdAt = metadata.createdAt;
  if (createdAt === null) {
    const ownerStat = await stat(ownerFile);
    createdAt =
      parseLockTimestamp(ownerStat.mtimeMs, observedAt) ??
      observeLockInstance(ownerFile, ownerStat, observedAt);
  }
  const ownerExited = metadata.pid !== null && !isProcessAlive(metadata.pid);
  const ownerlessLockIsStale = metadata.pid === null && observedAt - createdAt >= ownerlessGraceMs;
  return ownerExited || ownerlessLockIsStale;
}

async function removeAbandonedLock(
  lockFile: string,
  ownerlessGraceMs: number,
  observeLockInstance: ObserveLockInstance,
): Promise<LockRemovalAttempt> {
  try {
    const lockStat = await stat(lockFile);
    if (lockStat.isDirectory()) {
      const entries = await readdir(lockFile);
      const owners = entries.filter(
        (entry) => entry.startsWith("owner-") && entry.endsWith(".json"),
      );
      if (owners.length === 1) {
        const ownerFile = join(lockFile, owners[0]!);
        if (!(await isOwnerFileReclaimable(ownerFile, ownerlessGraceMs, observeLockInstance))) {
          return { removed: false };
        }
        // 按唯一 owner 文件删除相当于所有权校验：锁目录被替换后新 owner 的文件名不同，
        // rm 不会命中新锁，随后 rmdir 也会因目录非空而拒绝删除。
        await rm(ownerFile, { force: true });
        await rmdir(lockFile);
        return { removed: true };
      }

      const observedAt = Date.now();
      const directoryTimestamp =
        parseLockTimestamp(lockStat.mtimeMs, observedAt) ??
        observeLockInstance(lockFile, lockStat, observedAt);
      if (observedAt - directoryTimestamp < ownerlessGraceMs) {
        return { removed: false };
      }
      for (const owner of owners) {
        if (
          !(await isOwnerFileReclaimable(
            join(lockFile, owner),
            ownerlessGraceMs,
            observeLockInstance,
          ))
        ) {
          return { removed: false };
        }
      }
      // mkdir 成功后、owner 文件落盘前崩溃会留下空目录；损坏目录也可能包含多个 owner。
      // 只清理 stale 时观察到的条目，后来 owner 新增会让 rmdir 失败。
      await Promise.all(entries.map((entry) => rm(join(lockFile, entry), { force: true })));
      await rmdir(lockFile);
      return { removed: true };
    }

    const raw = await readFile(lockFile, "utf-8");
    if (!(await isOwnerFileReclaimable(lockFile, ownerlessGraceMs, observeLockInstance))) {
      return { removed: false };
    }
    // 兼容升级前遗留的单文件锁。
    if ((await readFile(lockFile, "utf-8")) !== raw) {
      return { removed: false };
    }
    await rm(lockFile, { force: true });
    return { removed: true };
  } catch (error) {
    return { removed: false, error };
  }
}

function createFileLockTimeoutError(
  filePath: string,
  lockFile: string,
  waitedMs: number,
  cause?: unknown,
): NodeJS.ErrnoException {
  const error = new Error(
    `等待文件锁超时（${waitedMs}ms）: ${lockFile}`,
  ) as NodeJS.ErrnoException & { cause?: unknown };
  error.code = LOCK_TIMEOUT_ERROR_CODE;
  error.path = filePath;
  error.syscall = "mkdir";
  error.cause = cause;
  return error;
}

export async function acquireFileLock(
  filePath: string,
  retryDelaysMs: readonly number[],
  ownerlessGraceMs: number,
  maxWaitMs: number,
): Promise<() => Promise<void>> {
  const lockFile = `${filePath}.lock`;
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const ownerFile = join(lockFile, `owner-${token}.json`);
  const payload = `${JSON.stringify({
    pid: process.pid,
    createdAt: Date.now(),
    token,
  })}\n`;
  const startedAt = Date.now();
  const effectiveOwnerlessGraceMs = Math.min(
    Math.max(ownerlessGraceMs, 0),
    Math.max(Math.floor(maxWaitMs / 2), 0),
  );
  const observeLockInstance = createLockInstanceObserver();
  let lastRemovalError: unknown;

  for (let attempt = 0; ; attempt += 1) {
    let createdLock = false;
    try {
      await mkdir(lockFile);
      createdLock = true;
      const createdLockStat = await stat(lockFile);
      await writeFile(ownerFile, payload, { encoding: "utf-8", flag: "wx" });
      const currentLockStat = await stat(lockFile);
      const currentOwners = (await readdir(lockFile)).filter(
        (entry) => entry.startsWith("owner-") && entry.endsWith(".json"),
      );
      if (
        currentLockStat.dev !== createdLockStat.dev ||
        currentLockStat.ino !== createdLockStat.ino ||
        currentOwners.length !== 1 ||
        currentOwners[0] !== `owner-${token}.json`
      ) {
        throw Object.assign(new Error("文件锁所有权在获取过程中被变更"), {
          code: "EEXIST",
        });
      }
      return async () => {
        // 只删除本 writer 的唯一 owner 文件；锁已被接管时不会碰到后来 writer 的 token。
        await rm(ownerFile, { force: true }).catch(() => {});
        await rmdir(lockFile).catch(() => {});
      };
    } catch (error) {
      if (createdLock) {
        await rm(ownerFile, { force: true }).catch(() => {});
        await rmdir(lockFile).catch(() => {});
      }
      const lostCreatedLock = createdLock && getErrorCode(error) === "ENOENT";
      if (!isFileExistsError(error) && !lostCreatedLock) {
        throw error;
      }

      // 只回收 owner 已退出或无 PID 且超过短 grace 的锁，其余竞争等待到 maxWaitMs。
      const elapsedMs = Date.now() - startedAt;
      if (elapsedMs >= maxWaitMs) {
        const removalErrorCode = getErrorCode(lastRemovalError);
        if (removalErrorCode === "EACCES" || removalErrorCode === "EPERM") {
          throw lastRemovalError;
        }
        throw createFileLockTimeoutError(filePath, lockFile, elapsedMs, error);
      }
      const removalAttempt = await removeAbandonedLock(
        lockFile,
        effectiveOwnerlessGraceMs,
        observeLockInstance,
      );
      if (removalAttempt.removed) {
        continue;
      }
      if (removalAttempt.error) {
        lastRemovalError = removalAttempt.error;
      }

      const remainingMs = Math.max(maxWaitMs - elapsedMs, 0);
      if (retryDelaysMs.length === 0 || remainingMs === 0) {
        const removalErrorCode = getErrorCode(lastRemovalError);
        if (removalErrorCode === "EACCES" || removalErrorCode === "EPERM") {
          throw lastRemovalError;
        }
        throw createFileLockTimeoutError(filePath, lockFile, elapsedMs, lastRemovalError ?? error);
      }

      const retryDelayMs = retryDelaysMs[Math.min(attempt, retryDelaysMs.length - 1)] ?? remainingMs;
      await sleep(Math.min(retryDelayMs, remainingMs));
    }
  }
}

/** 进程内先 FIFO 排队，每个进程只让队首去竞争 OS 锁，避免同进程惊群。 */
export async function withFileLock<T>(
  filePath: string,
  operation: () => Promise<T>,
  options: FileLockOptions = {},
): Promise<T> {
  const previousTail = processFileLockTails.get(filePath) ?? Promise.resolve();
  let releaseProcessQueue!: () => void;
  const currentTail = new Promise<void>((resolve) => {
    releaseProcessQueue = resolve;
  });
  processFileLockTails.set(filePath, currentTail);
  await previousTail;

  let releaseLock: (() => Promise<void>) | undefined;
  try {
    await mkdir(dirname(filePath), { recursive: true });
    releaseLock = await acquireFileLock(
      filePath,
      options.lockRetryDelaysMs ?? DEFAULT_LOCK_RETRY_DELAYS_MS,
      options.lockOwnerlessGraceMs ?? DEFAULT_LOCK_OWNERLESS_GRACE_MS,
      options.lockMaxWaitMs ?? DEFAULT_LOCK_MAX_WAIT_MS,
    );
    return await operation();
  } finally {
    try {
      await releaseLock?.();
    } finally {
      releaseProcessQueue();
      if (processFileLockTails.get(filePath) === currentTail) {
        processFileLockTails.delete(filePath);
      }
    }
  }
}

function isRetryableRenameError(error: unknown): boolean {
  const code = getErrorCode(error);
  return code === "EPERM" || code === "EBUSY" || code === "EACCES";
}

async function renameWithRetry(
  tempFile: string,
  filePath: string,
  retryDelaysMs: readonly number[],
): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(tempFile, filePath);
      return;
    } catch (error) {
      const delayMs = retryDelaysMs[attempt];
      if (delayMs === undefined || !isRetryableRenameError(error)) {
        throw error;
      }
      await sleep(delayMs);
    }
  }
}

/** 原子写文本文件：临时文件 + rename，Windows 上对 EPERM/EBUSY 重试。 */
export async function atomicWriteTextFile(
  filePath: string,
  content: string,
  renameRetryDelaysMs: readonly number[] = DEFAULT_RENAME_RETRY_DELAYS_MS,
): Promise<void> {
  const directory = dirname(filePath);
  const tempPath = join(
    directory,
    `.${basename(filePath)}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`,
  );
  await mkdir(directory, { recursive: true });
  try {
    await writeFile(tempPath, content, { encoding: "utf-8", mode: 0o600 });
    await renameWithRetry(tempPath, filePath, renameRetryDelaysMs);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}
