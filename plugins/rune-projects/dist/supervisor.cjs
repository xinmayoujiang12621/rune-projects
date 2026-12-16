"use strict";

// plugins/rune-projects/src/node/supervisor.ts
var import_node_child_process = require("node:child_process");
var import_node_fs4 = require("node:fs");
var import_node_path4 = require("node:path");

// plugins/rune-projects/src/node/core/serviceLogs.ts
var import_node_fs2 = require("node:fs");
var import_node_path2 = require("node:path");

// plugins/rune-projects/src/node/core/logger.ts
var import_node_util = require("node:util");
function enabledLevel() {
  return process.env.RUNE_PROJECTS_DEBUG?.trim() ? "debug" : "warn";
}
function createLogger(scope) {
  const write = (entry, args) => {
    try {
      process.stderr.write(`[${scope}] ${entry} ${(0, import_node_util.format)(...args)}
`);
    } catch {
    }
  };
  return {
    debug: (...args) => {
      if (enabledLevel() === "debug") write("debug:", args);
    },
    info: (...args) => {
      if (enabledLevel() === "debug") write("info:", args);
    },
    warn: (...args) => write("warn:", args),
    error: (...args) => write("error:", args)
  };
}

// plugins/rune-projects/src/node/core/paths.ts
var import_node_fs = require("node:fs");
var import_node_os = require("node:os");
var import_node_path = require("node:path");
var DATA_DIR_ENV = "RUNE_PROJECTS_DATA_DIR";
var CONFIG_FILE = "config.json";
function platformDefaultRoot() {
  if (process.platform === "win32") {
    const appData = process.env.APPDATA?.trim() || (0, import_node_path.join)((0, import_node_os.homedir)(), "AppData", "Roaming");
    return (0, import_node_path.join)(appData, "rune-projects");
  }
  if (process.platform === "darwin") {
    return (0, import_node_path.join)((0, import_node_os.homedir)(), "Library", "Application Support", "rune-projects");
  }
  const xdgData = process.env.XDG_DATA_HOME?.trim() || (0, import_node_path.join)((0, import_node_os.homedir)(), ".local", "share");
  return (0, import_node_path.join)(xdgData, "rune-projects");
}
function configuredRoot() {
  try {
    const file = (0, import_node_path.join)(platformDefaultRoot(), CONFIG_FILE);
    if (!(0, import_node_fs.existsSync)(file)) return null;
    const parsed = JSON.parse((0, import_node_fs.readFileSync)(file, "utf-8"));
    return typeof parsed.dataDir === "string" && parsed.dataDir.trim().length > 0 ? parsed.dataDir.trim() : null;
  } catch {
    return null;
  }
}
function dataRoot() {
  return process.env[DATA_DIR_ENV]?.trim() || configuredRoot() || platformDefaultRoot();
}
function runtimeDir() {
  return (0, import_node_path.join)(dataRoot(), "runtime");
}
function servicesRuntimeFile() {
  return (0, import_node_path.join)(runtimeDir(), "services-runtime.json");
}

// plugins/rune-projects/src/node/core/serviceLogs.ts
var logger = createLogger("serviceLogs");
var SERVICE_LOG_ROTATE_BYTES = 8 * 1024 * 1024;
var TAIL_CHUNK_BYTES = 64 * 1024;
function statePathForLog(logFile) {
  return (0, import_node_path2.join)((0, import_node_path2.dirname)(logFile), `${(0, import_node_path2.basename)(logFile, ".log")}.state.json`);
}
function writeServiceExitState(logFile, state) {
  try {
    (0, import_node_fs2.mkdirSync)((0, import_node_path2.dirname)(logFile), { recursive: true });
    (0, import_node_fs2.writeFileSync)(statePathForLog(logFile), JSON.stringify(state), "utf-8");
  } catch (cause) {
    logger.warn("\u5199\u5165\u670D\u52A1\u9000\u51FA\u72B6\u6001\u5931\u8D25:", logFile, cause);
  }
}
function rotateLogFileIfNeeded(logFile) {
  if (!(0, import_node_fs2.existsSync)(logFile) || (0, import_node_fs2.statSync)(logFile).size <= SERVICE_LOG_ROTATE_BYTES) return;
  const previous = `${logFile}.1`;
  (0, import_node_fs2.rmSync)(previous, { force: true });
  (0, import_node_fs2.renameSync)(logFile, previous);
}

// plugins/rune-projects/src/node/core/serviceOutput.ts
function stripAnsi(text) {
  return text.replace(/\u001b\[[0-9;]*m/g, "");
}
function decodeServiceOutput(chunk) {
  const utf8 = chunk.toString("utf-8");
  if (!utf8.includes("\uFFFD")) return utf8;
  try {
    const gbk = new TextDecoder("gbk").decode(chunk);
    const utf8Bad = (utf8.match(/\uFFFD/g) ?? []).length;
    const gbkBad = (gbk.match(/\uFFFD/g) ?? []).length;
    return gbkBad < utf8Bad ? gbk : utf8;
  } catch {
    return utf8;
  }
}
function createLineSplitter(onLine) {
  let carry = "";
  const push = (text) => {
    const data = carry + text;
    carry = "";
    const parts = data.split(/\r?\n/);
    carry = parts.pop() ?? "";
    for (const part of parts) onLine(part);
  };
  push.flush = () => {
    const rest = carry;
    carry = "";
    return rest;
  };
  return push;
}

// plugins/rune-projects/src/node/core/runtimeStore.ts
var import_node_fs3 = require("node:fs");

// plugins/rune-projects/src/node/core/fileLock.ts
var import_promises = require("node:fs/promises");
var import_node_path3 = require("node:path");
var import_promises2 = require("node:timers/promises");
var MAX_LOCK_METADATA_CLOCK_SKEW_MS = 5 * 6e4;
var DEFAULT_LOCK_RETRY_DELAYS_MS = [25, 50, 100, 200, 400];
var DEFAULT_LOCK_OWNERLESS_GRACE_MS = 100;
var DEFAULT_LOCK_MAX_WAIT_MS = 8e3;
var DEFAULT_RENAME_RETRY_DELAYS_MS = [50, 100, 200, 400, 800];
var LOCK_TIMEOUT_ERROR_CODE = "RUNE_PROJECTS_FILE_LOCK_TIMEOUT";
var processFileLockTails = /* @__PURE__ */ new Map();
function getErrorCode(error) {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return void 0;
  }
  const code = error.code;
  return typeof code === "string" ? code : void 0;
}
function isFileExistsError(error) {
  return getErrorCode(error) === "EEXIST";
}
function parseLockTimestamp(value, observedAt) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= observedAt + MAX_LOCK_METADATA_CLOCK_SKEW_MS ? value : null;
}
function parseLockMetadata(raw, observedAt) {
  try {
    const parsed = JSON.parse(raw);
    return {
      createdAt: parseLockTimestamp(parsed.createdAt, observedAt),
      pid: typeof parsed.pid === "number" && Number.isSafeInteger(parsed.pid) && parsed.pid > 0 ? parsed.pid : null
    };
  } catch {
    return { createdAt: null, pid: null };
  }
}
function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return getErrorCode(error) !== "ESRCH";
  }
}
function createLockInstanceObserver() {
  const observations = /* @__PURE__ */ new Map();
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
async function isOwnerFileReclaimable(ownerFile, ownerlessGraceMs, observeLockInstance) {
  const observedAt = Date.now();
  const raw = await (0, import_promises.readFile)(ownerFile, "utf-8");
  const metadata = parseLockMetadata(raw, observedAt);
  let createdAt = metadata.createdAt;
  if (createdAt === null) {
    const ownerStat = await (0, import_promises.stat)(ownerFile);
    createdAt = parseLockTimestamp(ownerStat.mtimeMs, observedAt) ?? observeLockInstance(ownerFile, ownerStat, observedAt);
  }
  const ownerExited = metadata.pid !== null && !isProcessAlive(metadata.pid);
  const ownerlessLockIsStale = metadata.pid === null && observedAt - createdAt >= ownerlessGraceMs;
  return ownerExited || ownerlessLockIsStale;
}
async function removeAbandonedLock(lockFile, ownerlessGraceMs, observeLockInstance) {
  try {
    const lockStat = await (0, import_promises.stat)(lockFile);
    if (lockStat.isDirectory()) {
      const entries = await (0, import_promises.readdir)(lockFile);
      const owners = entries.filter(
        (entry) => entry.startsWith("owner-") && entry.endsWith(".json")
      );
      if (owners.length === 1) {
        const ownerFile = (0, import_node_path3.join)(lockFile, owners[0]);
        if (!await isOwnerFileReclaimable(ownerFile, ownerlessGraceMs, observeLockInstance)) {
          return { removed: false };
        }
        await (0, import_promises.rm)(ownerFile, { force: true });
        await (0, import_promises.rmdir)(lockFile);
        return { removed: true };
      }
      const observedAt = Date.now();
      const directoryTimestamp = parseLockTimestamp(lockStat.mtimeMs, observedAt) ?? observeLockInstance(lockFile, lockStat, observedAt);
      if (observedAt - directoryTimestamp < ownerlessGraceMs) {
        return { removed: false };
      }
      for (const owner of owners) {
        if (!await isOwnerFileReclaimable(
          (0, import_node_path3.join)(lockFile, owner),
          ownerlessGraceMs,
          observeLockInstance
        )) {
          return { removed: false };
        }
      }
      await Promise.all(entries.map((entry) => (0, import_promises.rm)((0, import_node_path3.join)(lockFile, entry), { force: true })));
      await (0, import_promises.rmdir)(lockFile);
      return { removed: true };
    }
    const raw = await (0, import_promises.readFile)(lockFile, "utf-8");
    if (!await isOwnerFileReclaimable(lockFile, ownerlessGraceMs, observeLockInstance)) {
      return { removed: false };
    }
    if (await (0, import_promises.readFile)(lockFile, "utf-8") !== raw) {
      return { removed: false };
    }
    await (0, import_promises.rm)(lockFile, { force: true });
    return { removed: true };
  } catch (error) {
    return { removed: false, error };
  }
}
function createFileLockTimeoutError(filePath, lockFile, waitedMs, cause) {
  const error = new Error(
    `\u7B49\u5F85\u6587\u4EF6\u9501\u8D85\u65F6\uFF08${waitedMs}ms\uFF09: ${lockFile}`
  );
  error.code = LOCK_TIMEOUT_ERROR_CODE;
  error.path = filePath;
  error.syscall = "mkdir";
  error.cause = cause;
  return error;
}
async function acquireFileLock(filePath, retryDelaysMs, ownerlessGraceMs, maxWaitMs) {
  const lockFile = `${filePath}.lock`;
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const ownerFile = (0, import_node_path3.join)(lockFile, `owner-${token}.json`);
  const payload = `${JSON.stringify({
    pid: process.pid,
    createdAt: Date.now(),
    token
  })}
`;
  const startedAt = Date.now();
  const effectiveOwnerlessGraceMs = Math.min(
    Math.max(ownerlessGraceMs, 0),
    Math.max(Math.floor(maxWaitMs / 2), 0)
  );
  const observeLockInstance = createLockInstanceObserver();
  let lastRemovalError;
  for (let attempt = 0; ; attempt += 1) {
    let createdLock = false;
    try {
      await (0, import_promises.mkdir)(lockFile);
      createdLock = true;
      const createdLockStat = await (0, import_promises.stat)(lockFile);
      await (0, import_promises.writeFile)(ownerFile, payload, { encoding: "utf-8", flag: "wx" });
      const currentLockStat = await (0, import_promises.stat)(lockFile);
      const currentOwners = (await (0, import_promises.readdir)(lockFile)).filter(
        (entry) => entry.startsWith("owner-") && entry.endsWith(".json")
      );
      if (currentLockStat.dev !== createdLockStat.dev || currentLockStat.ino !== createdLockStat.ino || currentOwners.length !== 1 || currentOwners[0] !== `owner-${token}.json`) {
        throw Object.assign(new Error("\u6587\u4EF6\u9501\u6240\u6709\u6743\u5728\u83B7\u53D6\u8FC7\u7A0B\u4E2D\u88AB\u53D8\u66F4"), {
          code: "EEXIST"
        });
      }
      return async () => {
        await (0, import_promises.rm)(ownerFile, { force: true }).catch(() => {
        });
        await (0, import_promises.rmdir)(lockFile).catch(() => {
        });
      };
    } catch (error) {
      if (createdLock) {
        await (0, import_promises.rm)(ownerFile, { force: true }).catch(() => {
        });
        await (0, import_promises.rmdir)(lockFile).catch(() => {
        });
      }
      const lostCreatedLock = createdLock && getErrorCode(error) === "ENOENT";
      if (!isFileExistsError(error) && !lostCreatedLock) {
        throw error;
      }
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
        observeLockInstance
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
      await (0, import_promises2.setTimeout)(Math.min(retryDelayMs, remainingMs));
    }
  }
}
async function withFileLock(filePath, operation, options = {}) {
  const previousTail = processFileLockTails.get(filePath) ?? Promise.resolve();
  let releaseProcessQueue;
  const currentTail = new Promise((resolve) => {
    releaseProcessQueue = resolve;
  });
  processFileLockTails.set(filePath, currentTail);
  await previousTail;
  let releaseLock;
  try {
    await (0, import_promises.mkdir)((0, import_node_path3.dirname)(filePath), { recursive: true });
    releaseLock = await acquireFileLock(
      filePath,
      options.lockRetryDelaysMs ?? DEFAULT_LOCK_RETRY_DELAYS_MS,
      options.lockOwnerlessGraceMs ?? DEFAULT_LOCK_OWNERLESS_GRACE_MS,
      options.lockMaxWaitMs ?? DEFAULT_LOCK_MAX_WAIT_MS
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
function isRetryableRenameError(error) {
  const code = getErrorCode(error);
  return code === "EPERM" || code === "EBUSY" || code === "EACCES";
}
async function renameWithRetry(tempFile, filePath, retryDelaysMs) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await (0, import_promises.rename)(tempFile, filePath);
      return;
    } catch (error) {
      const delayMs = retryDelaysMs[attempt];
      if (delayMs === void 0 || !isRetryableRenameError(error)) {
        throw error;
      }
      await (0, import_promises2.setTimeout)(delayMs);
    }
  }
}
async function atomicWriteTextFile(filePath, content, renameRetryDelaysMs = DEFAULT_RENAME_RETRY_DELAYS_MS) {
  const directory = (0, import_node_path3.dirname)(filePath);
  const tempPath = (0, import_node_path3.join)(
    directory,
    `.${(0, import_node_path3.basename)(filePath)}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`
  );
  await (0, import_promises.mkdir)(directory, { recursive: true });
  try {
    await (0, import_promises.writeFile)(tempPath, content, { encoding: "utf-8", mode: 384 });
    await renameWithRetry(tempPath, filePath, renameRetryDelaysMs);
  } catch (error) {
    await (0, import_promises.rm)(tempPath, { force: true }).catch(() => void 0);
    throw error;
  }
}

// plugins/rune-projects/src/node/core/runtimeStore.ts
function serviceRuntimeFilePath() {
  return servicesRuntimeFile();
}
function loadServiceRuntimeStore(filePath = serviceRuntimeFilePath()) {
  try {
    const parsed = JSON.parse((0, import_node_fs3.readFileSync)(filePath, "utf-8"));
    return parsed.services && typeof parsed.services === "object" ? parsed.services : {};
  } catch {
    return {};
  }
}
async function saveServiceRuntimeStore(services, filePath = serviceRuntimeFilePath()) {
  await atomicWriteTextFile(filePath, `${JSON.stringify({ services }, null, 2)}
`);
}
async function mutateServiceRuntimeRecords(mutate, filePath = serviceRuntimeFilePath()) {
  return withFileLock(filePath, async () => {
    const records = loadServiceRuntimeStore(filePath);
    const result = await mutate(records);
    await saveServiceRuntimeStore(records, filePath);
    return result;
  });
}

// plugins/rune-projects/src/node/core/store.ts
var logger2 = createLogger("store");
function nowIso() {
  return (/* @__PURE__ */ new Date()).toISOString();
}

// plugins/rune-projects/src/node/supervisor.ts
var FLUSH_INTERVAL_MS = 100;
var FLUSH_BYTES = 64 * 1024;
function usage() {
  process.stderr.write("usage: supervisor.cjs [--detach] <config.json>\n");
  process.exit(2);
}
function parseArgs(argv) {
  const detach2 = argv[0] === "--detach";
  const configFile = detach2 ? argv[1] : argv[0];
  if (!configFile) usage();
  return { detach: detach2, configFile };
}
function detach(configFile) {
  const child = (0, import_node_child_process.spawn)(process.execPath, [__filename, configFile], {
    detached: true,
    stdio: "ignore",
    windowsHide: true
  });
  child.unref();
  child.once("error", (error) => {
    process.stderr.write(`spawn supervisor failed: ${String(error)}
`);
    process.exit(1);
  });
  process.stdout.write(`${child.pid ?? 0}
`, () => process.exit(0));
}
function killChildTree(child) {
  if (!child.pid || process.platform !== "win32") return;
  try {
    (0, import_node_child_process.spawn)("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
  } catch {
  }
}
function serviceBaseEnvironment() {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}
function supervise(config) {
  (0, import_node_fs4.mkdirSync)((0, import_node_path4.dirname)(config.logFile), { recursive: true });
  if ((0, import_node_fs4.existsSync)(config.logFile)) rotateLogFileIfNeeded(config.logFile);
  const fd = (0, import_node_fs4.openSync)(config.logFile, "a");
  let pending = "";
  let flushTimer = null;
  const flush = () => {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (!pending) return;
    try {
      (0, import_node_fs4.writeSync)(fd, pending, null, "utf-8");
    } catch {
    }
    pending = "";
  };
  const write = (text) => {
    pending += text;
    if (Buffer.byteLength(pending, "utf-8") >= FLUSH_BYTES) {
      flush();
      return;
    }
    flushTimer ??= setTimeout(() => {
      flushTimer = null;
      flush();
    }, FLUSH_INTERVAL_MS);
  };
  const logLine = (line) => {
    if (line.length === 0) return;
    write(`[${(/* @__PURE__ */ new Date()).toTimeString().slice(0, 8)}] ${line}
`);
  };
  let finished = false;
  const finish = (exitCode, marker) => {
    if (finished) return;
    finished = true;
    flush();
    logLine(marker);
    flush();
    writeServiceExitState(config.logFile, { lastExitCode: exitCode, exitedAt: nowIso() });
    void mutateServiceRuntimeRecords((records) => {
      const record = records[config.serviceId];
      if (record && record.pid === process.pid) delete records[config.serviceId];
    }, config.runtimeFile).catch(() => void 0).finally(() => {
      (0, import_node_fs4.closeSync)(fd);
      process.exit(0);
    });
  };
  const child = (0, import_node_child_process.spawn)(config.command.file, config.command.args, {
    cwd: config.command.cwd || void 0,
    env: { ...serviceBaseEnvironment(), ...config.command.env },
    windowsVerbatimArguments: config.command.verbatimArgs === true,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"]
  });
  const splitters = [];
  const attach = (stream) => {
    if (!stream) return;
    const splitter = createLineSplitter(logLine);
    splitters.push(splitter);
    stream.on("data", (chunk) => {
      splitter(stripAnsi(decodeServiceOutput(chunk)));
    });
  };
  logLine(`===== \u670D\u52A1\u542F\u52A8 (PID: ${child.pid ?? "?"}) =====`);
  attach(child.stdout);
  attach(child.stderr);
  process.on("uncaughtException", (error) => {
    try {
      logLine(`===== \u76D1\u7763\u8FDB\u7A0B\u5F02\u5E38: ${String(error)} =====`);
    } catch {
    }
    killChildTree(child);
    finish(null, "===== \u76D1\u7763\u8FDB\u7A0B\u5DF2\u7EC8\u6B62\uFF0C\u670D\u52A1\u968F\u4E4B\u505C\u6B62 =====");
  });
  child.once("error", (error) => finish(null, `===== \u542F\u52A8\u5931\u8D25: ${String(error)} =====`));
  child.once("exit", (code) => {
    for (const splitter of splitters) logLine(splitter.flush());
    finish(code, `===== \u8FDB\u7A0B\u5DF2\u9000\u51FA (code: ${code ?? "null"}) =====`);
  });
}
function main() {
  const { detach: shouldDetach, configFile } = parseArgs(process.argv.slice(2));
  if (shouldDetach) {
    detach(configFile);
    return;
  }
  let config;
  try {
    config = JSON.parse((0, import_node_fs4.readFileSync)(configFile, "utf-8"));
  } catch (error) {
    process.stderr.write(`supervisor: cannot read config: ${String(error)}
`);
    process.exit(2);
  }
  try {
    (0, import_node_fs4.unlinkSync)(configFile);
  } catch {
  }
  supervise(config);
}
main();
