"use strict";

// plugins/rune-projects/src/node/daemon.ts
var import_node_child_process5 = require("node:child_process");
var import_node_fs9 = require("node:fs");
var import_promises5 = require("node:fs/promises");
var import_node_path9 = require("node:path");

// plugins/rune-projects/src/node/core/daemon.ts
var import_node_child_process = require("node:child_process");
var import_node_fs3 = require("node:fs");
var import_node_path3 = require("node:path");

// plugins/rune-projects/src/node/core/paths.ts
var import_node_fs = require("node:fs");
var import_node_os = require("node:os");
var import_node_path = require("node:path");
var import_node_url = require("node:url");
var import_meta = {};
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
function dataDir() {
  return (0, import_node_path.join)(dataRoot(), "data");
}
function databasePath() {
  return (0, import_node_path.join)(dataDir(), "rune-projects.db");
}
function projectDataDir(projectId) {
  return (0, import_node_path.join)(dataDir(), "project_data", projectId);
}
function runtimeDir() {
  return (0, import_node_path.join)(dataRoot(), "runtime");
}
function serviceLogDir() {
  return (0, import_node_path.join)(runtimeDir(), "service-logs");
}
function servicesRuntimeFile() {
  return (0, import_node_path.join)(runtimeDir(), "services-runtime.json");
}
function launchEndpointFile() {
  return (0, import_node_path.join)(runtimeDir(), "launch-endpoint.json");
}
function daemonRecordFile() {
  return (0, import_node_path.join)(runtimeDir(), "daemon.json");
}
function daemonLogFile() {
  return (0, import_node_path.join)(runtimeDir(), "daemon.log");
}
function distDir() {
  if (typeof __dirname !== "undefined") return __dirname;
  return (0, import_node_path.dirname)((0, import_node_url.fileURLToPath)(import_meta.url));
}

// plugins/rune-projects/src/node/core/runtimeStore.ts
var import_node_fs2 = require("node:fs");

// plugins/rune-projects/src/node/core/fileLock.ts
var import_promises = require("node:fs/promises");
var import_node_path2 = require("node:path");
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
        const ownerFile = (0, import_node_path2.join)(lockFile, owners[0]);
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
          (0, import_node_path2.join)(lockFile, owner),
          ownerlessGraceMs,
          observeLockInstance
        )) {
          return { removed: false };
        }
      }
      await Promise.all(entries.map((entry) => (0, import_promises.rm)((0, import_node_path2.join)(lockFile, entry), { force: true })));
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
  const ownerFile = (0, import_node_path2.join)(lockFile, `owner-${token}.json`);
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
    await (0, import_promises.mkdir)((0, import_node_path2.dirname)(filePath), { recursive: true });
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
  const directory = (0, import_node_path2.dirname)(filePath);
  const tempPath = (0, import_node_path2.join)(
    directory,
    `.${(0, import_node_path2.basename)(filePath)}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`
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
var SERVICE_STARTING_RECORD_TTL_MS = 6e4;
function serviceRuntimeFilePath() {
  return servicesRuntimeFile();
}
function loadServiceRuntimeStore(filePath = serviceRuntimeFilePath()) {
  try {
    const parsed = JSON.parse((0, import_node_fs2.readFileSync)(filePath, "utf-8"));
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
function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}
function evaluateRuntimeRecord(record, now = Date.now()) {
  if (!record) return "stopped";
  if (record.pid > 0) return isPidAlive(record.pid) ? "running" : "stopped";
  const startedAtMs = Date.parse(record.startedAt);
  return Number.isFinite(startedAtMs) && now - startedAtMs < SERVICE_STARTING_RECORD_TTL_MS ? "starting" : "stopped";
}

// plugins/rune-projects/src/node/core/daemon.ts
var DAEMON_SCRIPT_ENV = "RUNE_PROJECTS_DAEMON_SCRIPT";
var SPAWN_TIMEOUT_MS = 2e4;
var daemonMode = false;
var spawning = null;
function daemonEnabled() {
  return daemonMode;
}
function daemonScriptPath() {
  const override = process.env[DAEMON_SCRIPT_ENV]?.trim();
  if (override) return override;
  return (0, import_node_path3.join)(distDir(), "daemon.cjs");
}
function readDaemonRecord() {
  let raw;
  try {
    raw = (0, import_node_fs3.readFileSync)(daemonRecordFile(), "utf-8");
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(raw);
    const { pid, port, token, startedAt } = parsed;
    if (typeof pid !== "number" || !Number.isInteger(pid) || typeof port !== "number" || !Number.isInteger(port) || typeof token !== "string" || token.length < 16) {
      return null;
    }
    return { pid, port, token, startedAt: typeof startedAt === "string" ? startedAt : "" };
  } catch {
    return null;
  }
}
function liveDaemon() {
  const record = readDaemonRecord();
  return record && isPidAlive(record.pid) ? record : null;
}
async function ensureDaemon() {
  const running = liveDaemon();
  if (running) return running;
  spawning ??= spawnDaemon().finally(() => {
    spawning = null;
  });
  return spawning;
}
async function spawnDaemon() {
  const script = daemonScriptPath();
  if (!(0, import_node_fs3.existsSync)(script)) {
    throw new Error(`\u5B88\u62A4\u8FDB\u7A0B\u811A\u672C\u7F3A\u5931: ${script}\uFF08\u8BF7\u91CD\u65B0\u6784\u5EFA\u5E76\u66F4\u65B0\u63D2\u4EF6\uFF09`);
  }
  const env = { ...process.env };
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = "1";
  (0, import_node_fs3.mkdirSync)(runtimeDir(), { recursive: true });
  await new Promise((resolve, reject) => {
    const starter = (0, import_node_child_process.spawn)(process.execPath, [script, "--detach"], {
      env,
      // 不继承调用方的工作目录：守护进程常驻，攥着工作目录会让目录删不掉、改不了名
      cwd: runtimeDir(),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });
    let stderr = "";
    const timer = setTimeout(() => {
      starter.kill();
      reject(new Error("\u62C9\u8D77\u5B88\u62A4\u8FDB\u7A0B\u8D85\u65F6"));
    }, SPAWN_TIMEOUT_MS);
    starter.stderr?.on("data", (chunk) => {
      stderr += chunk.toString("utf-8");
    });
    starter.once("error", (error) => {
      clearTimeout(timer);
      reject(new Error(`\u62C9\u8D77\u5B88\u62A4\u8FDB\u7A0B\u5931\u8D25: ${String(error)}`));
    });
    starter.once("exit", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`\u5B88\u62A4\u8FDB\u7A0B\u4E2D\u4ECB\u8FDB\u7A0B\u542F\u52A8\u5931\u8D25 (code ${code}): ${stderr.trim() || "\u65E0\u8F93\u51FA"}`));
    });
  });
  const deadline = Date.now() + SPAWN_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const record = readDaemonRecord();
    if (record && isPidAlive(record.pid)) return record;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("\u5B88\u62A4\u8FDB\u7A0B\u542F\u52A8\u8D85\u65F6\uFF08\u672A\u5199\u51FA\u767B\u8BB0\u6587\u4EF6\uFF09");
}

// plugins/rune-projects/src/node/core/launchBridge.ts
var import_node_crypto = require("node:crypto");
var import_node_fs4 = require("node:fs");
var import_node_http = require("node:http");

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

// plugins/rune-projects/src/node/core/launchBridge.ts
var logger = createLogger("launchBridge");
var REQUEST_TIMEOUT_MS = 2e4;
var MAX_BODY_BYTES = 4 * 1024 * 1024;
var ENDPOINT_CLAIM_INTERVAL_MS = 2e3;
function launchEndpointPath() {
  return launchEndpointFile();
}
function readLaunchEndpoint() {
  let raw;
  try {
    raw = (0, import_node_fs4.readFileSync)(launchEndpointPath(), "utf-8");
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(raw);
    const { pid, port, token, startedAt, owner } = parsed;
    if (typeof pid !== "number" || !Number.isInteger(pid) || typeof port !== "number" || !Number.isInteger(port) || typeof token !== "string" || token.length < 16) {
      return null;
    }
    return {
      pid,
      port,
      token,
      startedAt: typeof startedAt === "string" ? startedAt : "",
      ...owner === "daemon" || owner === "extension-host" ? { owner } : {}
    };
  } catch {
    return null;
  }
}
function removeEndpointFile(endpoint) {
  const current = readLaunchEndpoint();
  if (!current || current.pid !== endpoint.pid || current.token !== endpoint.token) return;
  try {
    (0, import_node_fs4.rmSync)(launchEndpointPath(), { force: true });
  } catch {
  }
}
function launchOwner() {
  const endpoint = readLaunchEndpoint();
  if (!endpoint || !isPidAlive(endpoint.pid)) return "session";
  return endpoint.owner ?? "extension-host";
}
async function requestRemoteLaunch(config, endpoint) {
  const response = await fetch(`http://127.0.0.1:${endpoint.port}/launch`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${endpoint.token}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify(config),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || typeof payload.pid !== "number" || !Number.isInteger(payload.pid)) {
    const message = typeof payload.error === "string" && payload.error ? payload.error : `HTTP ${response.status}`;
    const owner = endpoint.owner ?? "extension-host";
    throw new Error(`\u7ECF${owner === "daemon" ? "\u5B88\u62A4\u8FDB\u7A0B" : "\u6269\u5C55\u5BBF\u4E3B"}\u62C9\u8D77\u7AEF\u70B9\u5931\u8D25\uFF1A${message}`);
  }
  return payload.pid;
}
function readJsonBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("\u8BF7\u6C42\u4F53\u8FC7\u5927"));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf-8")));
      } catch {
        reject(new Error("\u8BF7\u6C42\u4F53\u4E0D\u662F\u5408\u6CD5 JSON"));
      }
    });
    request.on("error", reject);
  });
}
function sendJson(response, status, body) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  response.end(JSON.stringify(body));
}
function isLoopbackHost(request, port) {
  const host = request.headers.host;
  return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
}
async function startLaunchServer(launch, options) {
  const endpoint = {
    pid: process.pid,
    port: 0,
    token: (0, import_node_crypto.randomBytes)(32).toString("hex"),
    startedAt: (/* @__PURE__ */ new Date()).toISOString(),
    owner: options.owner
  };
  const handle = async (request, response) => {
    options.onRequest?.();
    if (!isLoopbackHost(request, endpoint.port)) {
      sendJson(response, 403, { error: "forbidden host" });
      return;
    }
    if (options.route && await options.route(request, response, endpoint)) return;
    const url = (request.url ?? "/").split("?")[0];
    if (request.method !== "POST" || url !== "/launch") {
      sendJson(response, 404, { error: "not found" });
      return;
    }
    if (request.headers.authorization !== `Bearer ${endpoint.token}`) {
      sendJson(response, 401, { error: "unauthorized" });
      return;
    }
    try {
      const config = await readJsonBody(request);
      if (!config || typeof config !== "object" || !config.command || typeof config.command.file !== "string" || !Array.isArray(config.command.args) || typeof config.serviceId !== "string" || typeof config.logFile !== "string" || typeof config.runtimeFile !== "string") {
        sendJson(response, 400, { error: "\u62C9\u8D77\u8BF7\u6C42\u7F3A\u5C11\u5FC5\u8981\u5B57\u6BB5" });
        return;
      }
      const pid = await launch(config);
      sendJson(response, 200, { pid });
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      logger.warn("\u62C9\u8D77\u670D\u52A1\u5931\u8D25:", message);
      sendJson(response, 500, { error: message });
    }
  };
  const server = (0, import_node_http.createServer)((request, response) => {
    void handle(request, response);
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("\u65E0\u6CD5\u83B7\u53D6\u62C9\u8D77\u7AEF\u70B9\u7AEF\u53E3");
  }
  endpoint.port = address.port;
  const publish = () => withFileLock(launchEndpointPath(), async () => {
    const current = readLaunchEndpoint();
    if (current && current.pid !== process.pid && isPidAlive(current.pid)) return false;
    await atomicWriteTextFile(launchEndpointPath(), `${JSON.stringify(endpoint, null, 2)}
`);
    return true;
  });
  await publish();
  return {
    endpoint,
    claim: publish,
    claimed: () => {
      const current = readLaunchEndpoint();
      return Boolean(current && current.pid === endpoint.pid && current.token === endpoint.token);
    },
    close: async () => {
      removeEndpointFile(endpoint);
      await new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    }
  };
}

// plugins/rune-projects/src/node/core/services.ts
var import_node_child_process2 = require("node:child_process");
var import_node_fs7 = require("node:fs");
var import_promises4 = require("node:fs/promises");
var import_node_net = require("node:net");
var import_node_path7 = require("node:path");

// plugins/rune-projects/src/node/core/scanner.ts
var import_promises3 = require("node:fs/promises");
var import_node_path4 = require("node:path");
var logger2 = createLogger("scanner");
var SCAN_DEFAULT_MAX_DEPTH = 4;
var SCAN_DEFAULT_MAX_DIRS = 4e3;
function clampScanDepth(depth) {
  const value = depth ?? SCAN_DEFAULT_MAX_DEPTH;
  return Math.min(6, Math.max(1, Math.trunc(value)));
}
var PRUNE_DIRS = /* @__PURE__ */ new Set([
  "node_modules",
  ".git",
  ".svn",
  ".hg",
  "target",
  "dist",
  "build",
  "out",
  ".next",
  ".nuxt",
  "venv",
  ".venv",
  "env",
  "__pycache__",
  ".idea",
  ".vscode",
  "coverage",
  ".turbo",
  ".cache",
  "vendor",
  "bin",
  "obj",
  ".tox",
  ".mypy_cache",
  ".pytest_cache",
  ".gradle",
  ".mvn",
  ".angular"
]);
var WORKSPACE_MARKER_FILES = ["pnpm-workspace.yaml", "lerna.json", "turbo.json", "nx.json", "rush.json"];
var VITE_CONFIG_FILES = [
  "vite.config.ts",
  "vite.config.js",
  "vite.config.mts",
  "vite.config.mjs",
  "vite.config.cts",
  "vite.config.cjs"
];
var NEXT_CONFIG_FILES = ["next.config.js", "next.config.mjs", "next.config.ts"];
var PROJECT_MARKER_FILES = [
  "package.json",
  "pyproject.toml",
  "requirements.txt",
  "Cargo.toml",
  "go.mod",
  "pom.xml",
  "build.gradle",
  "build.gradle.kts",
  "composer.json"
];
var GENERIC_PROJECT_NAMES = /* @__PURE__ */ new Set([
  "backend",
  "frontend",
  "server",
  "client",
  "api",
  "app",
  "web",
  "service",
  "admin",
  "portal",
  "worker",
  "mobile",
  "shared",
  "common"
]);
var PY_ENTRY_CANDIDATES = ["main.py", "app.py", "application.py", "server.py"];
var PORT_MIN = 1024;
var PORT_MAX = 65535;
async function isFile(path) {
  try {
    return (await (0, import_promises3.stat)(path)).isFile();
  } catch {
    return false;
  }
}
async function isDir(path) {
  try {
    return (await (0, import_promises3.stat)(path)).isDirectory();
  } catch {
    return false;
  }
}
async function readText(path) {
  try {
    return await (0, import_promises3.readFile)(path, "utf-8");
  } catch {
    return null;
  }
}
async function readJson(path) {
  const text = await readText(path);
  if (text === null) return null;
  try {
    const value = JSON.parse(text);
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function dirName(dir) {
  const trimmed = dir.replace(/[\\/]+$/, "");
  const base = (0, import_node_path4.basename)(trimmed);
  return base.length > 0 ? base : dir;
}
function parentDirName(dir) {
  const trimmed = dir.replace(/[\\/]+$/, "");
  return (0, import_node_path4.basename)((0, import_node_path4.dirname)(trimmed));
}
function qualifyGenericName(dir, name) {
  if (!GENERIC_PROJECT_NAMES.has(name.toLowerCase())) return name;
  const parent = parentDirName(dir).trim();
  if (parent.length === 0 || parent.toLowerCase() === name.toLowerCase()) return name;
  return `${parent}-${name}`;
}
function readTomlName(text) {
  let inSection = false;
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (t.startsWith("[")) {
      inSection = t === "[package]" || t === "[project]";
      continue;
    }
    if (inSection && t.startsWith("name")) {
      const val = t.split("=")[1];
      if (val === void 0) continue;
      const v = val.trim().replace(/^["']+|["']+$/g, "").trim();
      if (v.length > 0) return v;
    }
  }
  return void 0;
}
function isAsciiAlnum(code) {
  return code >= 48 && code <= 57 || code >= 65 && code <= 90 || code >= 97 && code <= 122;
}
function parsePortNumber(text) {
  if (!/^[+-]?\d+$/.test(text)) return void 0;
  const value = Number(text);
  if (!Number.isSafeInteger(value)) return void 0;
  return value >= PORT_MIN && value <= PORT_MAX ? value : void 0;
}
function parseKeyedPort(text, key) {
  let start = 0;
  while (start <= text.length) {
    const pos = text.indexOf(key, start);
    if (pos < 0) return void 0;
    const beforeOk = pos === 0 || !isAsciiAlnum(text.charCodeAt(pos - 1)) && text[pos - 1] !== "_";
    const after = pos + key.length;
    const afterOk = after >= text.length || !isAsciiAlnum(text.charCodeAt(after)) && text[after] !== "_";
    if (beforeOk && afterOk) {
      let rest = text.slice(after).trimStart();
      if (rest.startsWith(":") || rest.startsWith("=")) {
        rest = rest.slice(1).trimStart();
        const digits = /^\d+/.exec(rest)?.[0] ?? "";
        const port = parsePortNumber(digits);
        if (port !== void 0) return port;
      }
    }
    start = after;
  }
  return void 0;
}
function trimToken(token, chars) {
  let result = token;
  while (result.length > 0 && chars.includes(result[0])) result = result.slice(1);
  while (result.length > 0 && chars.includes(result[result.length - 1])) result = result.slice(0, -1);
  return result;
}
function parseFlagPort(text) {
  const tokens = text.split(/\s+/);
  for (let i = 0; i < tokens.length; i += 1) {
    const token = trimToken(tokens[i], `"',`);
    if (token.startsWith("--port=")) {
      const port = parsePortNumber(token.slice("--port=".length));
      if (port !== void 0) return port;
    } else if (token === "--port" || token === "-p") {
      const next = tokens[i + 1];
      if (next !== void 0) {
        const port = parsePortNumber(trimToken(next, `"',`));
        if (port !== void 0) return port;
      }
    }
  }
  return void 0;
}
function configPathFromScript(script) {
  const tokens = script.split(/\s+/);
  for (let i = 0; i < tokens.length; i += 1) {
    const token = trimToken(tokens[i], `"'`);
    if (token === "--config") {
      const next = tokens[i + 1];
      if (next !== void 0) {
        const value = trimToken(next, `"'`);
        if (value.length > 0) return value;
      }
    } else if (token.startsWith("--config=")) {
      const value = trimToken(token.slice("--config=".length), `"'`);
      if (value.length > 0) return value;
    }
  }
  return void 0;
}
function resolveDevScripts(scripts) {
  if (!isRecord(scripts)) return [];
  const dev = scripts.dev;
  if (typeof dev === "string") return [["dev", dev]];
  const prefixed = [];
  for (const [key, value] of Object.entries(scripts)) {
    if (key.startsWith("dev:") && typeof value === "string") prefixed.push([key, value]);
  }
  prefixed.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return prefixed;
}
function pkgHasWorkspaces(pkg) {
  return Array.isArray(pkg.workspaces) && pkg.workspaces.length > 0;
}
function isOrchestratorWrapper(pkg) {
  const scripts = pkg.scripts;
  if (!isRecord(scripts)) return false;
  const dev = scripts.dev;
  const devHasConcurrently = typeof dev === "string" && dev.includes("concurrently");
  if (!devHasConcurrently) return false;
  return Object.values(scripts).some((value) => typeof value === "string" && value.includes("cd "));
}
async function findVenv(dir, maxUp) {
  const pythonRel = process.platform === "win32" ? (0, import_node_path4.join)("Scripts", "python.exe") : (0, import_node_path4.join)("bin", "python");
  let current = dir.replace(/[\\/]+$/, "");
  let up = 0;
  while (current) {
    for (const name of [".venv", "venv"]) {
      const candidate = (0, import_node_path4.join)(current, name);
      if (await isFile((0, import_node_path4.join)(candidate, pythonRel))) return candidate;
    }
    if (up >= maxUp) break;
    up += 1;
    const parent = (0, import_node_path4.dirname)(current);
    current = parent === current ? void 0 : parent;
  }
  return void 0;
}
async function detectFastapiEntry(dir) {
  for (const candidate of PY_ENTRY_CANDIDATES) {
    const text = await readText((0, import_node_path4.join)(dir, candidate));
    if (text === null) continue;
    const framework = text.includes("FastAPI(") ? "fastapi" : text.includes("Flask(") ? "flask" : void 0;
    if (framework) {
      return { entryPoint: `${candidate.replace(/\.py$/, "")}:app`, framework, entryFile: candidate };
    }
  }
  return { entryPoint: "main:app" };
}
async function detectPythonPort(entryPath) {
  const text = await readText(entryPath);
  if (text === null) return void 0;
  return parseKeyedPort(text, "port") ?? parseFlagPort(text);
}
async function detectPython(dir) {
  const [hasPyproject, hasRequirements] = await Promise.all([
    isFile((0, import_node_path4.join)(dir, "pyproject.toml")),
    isFile((0, import_node_path4.join)(dir, "requirements.txt"))
  ]);
  let name = dirName(dir);
  if (hasPyproject) {
    const pyproject = await readText((0, import_node_path4.join)(dir, "pyproject.toml"));
    name = (pyproject ? readTomlName(pyproject) : void 0) ?? dirName(dir);
  }
  const venvPath = await findVenv(dir, 3);
  const probe = await detectFastapiEntry(dir);
  const port = probe.entryFile ? await detectPythonPort((0, import_node_path4.join)(dir, probe.entryFile)) ?? 0 : 0;
  const techStack = ["python"];
  if (probe.framework) techStack.push(probe.framework);
  const evidence = [];
  if (hasPyproject) evidence.push("pyproject.toml");
  if (hasRequirements) evidence.push("requirements.txt");
  if (port > 0) evidence.push(`port=${port}`);
  const confidence = venvPath ? 0.9 : 0.55;
  if (!venvPath) evidence.push("no-venv:\u7528\u6237\u9700\u914D\u7F6E");
  return {
    name,
    path: dir,
    serviceType: "fastapi",
    startCommand: "python -m uvicorn main:app",
    venvPath: venvPath ?? null,
    entryPoint: probe.entryPoint,
    suggestedPort: port,
    techStack,
    confidence,
    evidence
  };
}
var NODE_DEP_TECH = [
  ["react", "react"],
  ["vue", "vue"],
  ["next", "next"],
  ["nuxt", "nuxt"],
  ["vite", "vite"],
  ["express", "express"]
];
async function detectNodePort(dir, devScript, _isNext) {
  const flagPort = parseFlagPort(devScript);
  if (flagPort !== void 0) return flagPort;
  const configPath = configPathFromScript(devScript);
  if (configPath) {
    const text = await readText((0, import_node_path4.join)(dir, configPath));
    if (text !== null) {
      const port = parseKeyedPort(text, "port");
      if (port !== void 0) return port;
    }
  }
  for (const configFile of VITE_CONFIG_FILES) {
    const path = (0, import_node_path4.join)(dir, configFile);
    if (!await isFile(path)) continue;
    const text = await readText(path);
    if (text !== null) {
      const port = parseKeyedPort(text, "port");
      if (port !== void 0) return port;
    }
  }
  return 0;
}
async function detectNode(dir) {
  const pkg = await readJson((0, import_node_path4.join)(dir, "package.json"));
  if (!pkg) return [];
  const baseName = typeof pkg.name === "string" && pkg.name.length > 0 ? pkg.name : dirName(dir);
  const devScripts = resolveDevScripts(pkg.scripts);
  if (devScripts.length === 0) return [];
  const [hasPnpmLock, hasYarnLock, hasNpmLock] = await Promise.all([
    isFile((0, import_node_path4.join)(dir, "pnpm-lock.yaml")),
    isFile((0, import_node_path4.join)(dir, "yarn.lock")),
    isFile((0, import_node_path4.join)(dir, "package-lock.json"))
  ]);
  const [runner, confidence] = hasPnpmLock ? ["pnpm", 0.95] : hasYarnLock ? ["yarn", 0.9] : hasNpmLock ? ["npm", 0.9] : ["npm", 0.7];
  const deps = isRecord(pkg.dependencies) ? pkg.dependencies : {};
  const techStack = ["node"];
  let isNext = false;
  for (const key of Object.keys(deps)) {
    if (key === "next") isNext = true;
    if (key === "@nestjs/core" || key === "nest") {
      techStack.push("nestjs");
      continue;
    }
    const tech = NODE_DEP_TECH.find(([dep]) => dep === key)?.[1];
    if (tech) techStack.push(tech);
  }
  const multiple = devScripts.length > 1;
  const out = [];
  for (const [scriptKey, devCmd] of devScripts) {
    const name = multiple && scriptKey !== "dev" ? `${baseName}-${scriptKey.slice("dev:".length)}` : baseName;
    const startCommand = runner === "yarn" ? `yarn ${scriptKey}` : `${runner} run ${scriptKey}`;
    const port = await detectNodePort(dir, devCmd, isNext);
    const evidence = [`package.json (lockfile=${runner})`];
    if (scriptKey !== "dev") evidence.push(`script=${scriptKey}`);
    if (port > 0) evidence.push(`port=${port}`);
    out.push({
      name,
      path: dir,
      serviceType: "react",
      startCommand,
      venvPath: null,
      entryPoint: null,
      suggestedPort: port,
      techStack: [...techStack],
      confidence,
      evidence
    });
  }
  return out;
}
async function detectCargo(dir) {
  const text = await readText((0, import_node_path4.join)(dir, "Cargo.toml")) ?? "";
  const name = readTomlName(text) ?? dirName(dir);
  const techStack = ["rust"];
  if (text.includes("actix-web")) techStack.push("actix");
  if (text.includes("axum")) techStack.push("axum");
  if (text.includes("rocket")) techStack.push("rocket");
  return {
    name,
    path: dir,
    serviceType: "custom",
    startCommand: "cargo run",
    venvPath: null,
    entryPoint: null,
    suggestedPort: 0,
    techStack,
    confidence: 0.85,
    evidence: ["Cargo.toml"]
  };
}
async function detectGo(dir) {
  const goSum = await readText((0, import_node_path4.join)(dir, "go.sum")) ?? "";
  const techStack = ["go"];
  if (goSum.includes("github.com/gin-gonic/gin")) techStack.push("gin");
  if (goSum.includes("labstack/echo")) techStack.push("echo");
  if (goSum.includes("gofiber/fiber")) techStack.push("fiber");
  return {
    name: dirName(dir),
    path: dir,
    serviceType: "custom",
    startCommand: "go run .",
    venvPath: null,
    entryPoint: null,
    suggestedPort: 0,
    techStack,
    confidence: 0.8,
    evidence: ["go.mod"]
  };
}
async function detectMaven(dir) {
  const text = await readText((0, import_node_path4.join)(dir, "pom.xml")) ?? "";
  const isSpring = text.includes("spring-boot-starter");
  const techStack = ["java"];
  if (isSpring) techStack.push("spring-boot");
  return {
    name: dirName(dir),
    path: dir,
    serviceType: "custom",
    startCommand: isSpring ? "mvn spring-boot:run" : "mvn",
    venvPath: null,
    entryPoint: null,
    suggestedPort: 0,
    techStack,
    confidence: isSpring ? 0.85 : 0.6,
    evidence: ["pom.xml"]
  };
}
async function detectGradle(dir) {
  const gradleFile = await isFile((0, import_node_path4.join)(dir, "build.gradle")) ? "build.gradle" : "build.gradle.kts";
  const text = await readText((0, import_node_path4.join)(dir, gradleFile)) ?? "";
  const isSpring = text.includes("org.springframework.boot") || text.includes("spring-boot");
  const techStack = ["java", "gradle"];
  if (isSpring) techStack.push("spring-boot");
  return {
    name: dirName(dir),
    path: dir,
    serviceType: "custom",
    startCommand: isSpring ? "gradle bootRun" : "gradle",
    venvPath: null,
    entryPoint: null,
    suggestedPort: 0,
    techStack,
    confidence: isSpring ? 0.8 : 0.55,
    evidence: [gradleFile]
  };
}
async function detectComposer(dir) {
  const text = await readText((0, import_node_path4.join)(dir, "composer.json")) ?? "";
  const isLaravel = text.includes("laravel/framework") || await isFile((0, import_node_path4.join)(dir, "artisan"));
  const techStack = ["php"];
  if (isLaravel) techStack.push("laravel");
  return {
    name: dirName(dir),
    path: dir,
    serviceType: "custom",
    startCommand: isLaravel ? "php artisan serve" : "php -S 0.0.0.0:8000",
    venvPath: null,
    entryPoint: null,
    suggestedPort: 8e3,
    techStack,
    confidence: isLaravel ? 0.7 : 0.6,
    evidence: ["composer.json"]
  };
}
function detectDotnet(dir) {
  return {
    name: dirName(dir),
    path: dir,
    serviceType: "custom",
    startCommand: "dotnet run",
    venvPath: null,
    entryPoint: null,
    suggestedPort: 0,
    techStack: ["dotnet", "csharp"],
    confidence: 0.8,
    evidence: ["*.csproj"]
  };
}
async function hasCsprojFile(dir) {
  try {
    const entries = await (0, import_promises3.readdir)(dir);
    return entries.some((name) => name.endsWith(".csproj"));
  } catch {
    return false;
  }
}
async function detectTauri(dir) {
  const pkg = await readJson((0, import_node_path4.join)(dir, "package.json"));
  if (!pkg) return null;
  const deps = {
    ...isRecord(pkg.dependencies) ? pkg.dependencies : {},
    ...isRecord(pkg.devDependencies) ? pkg.devDependencies : {}
  };
  const hasCli = "@tauri-apps/cli" in deps;
  const hasConf = await isFile((0, import_node_path4.join)(dir, "src-tauri", "tauri.conf.json"));
  if (!hasCli && !hasConf) return null;
  const scripts = isRecord(pkg.scripts) ? pkg.scripts : {};
  const [hasPnpmLock, hasYarnLock, hasNpmLock] = await Promise.all([
    isFile((0, import_node_path4.join)(dir, "pnpm-lock.yaml")),
    isFile((0, import_node_path4.join)(dir, "yarn.lock")),
    isFile((0, import_node_path4.join)(dir, "package-lock.json"))
  ]);
  const runner = hasPnpmLock ? "pnpm" : hasYarnLock ? "yarn" : hasNpmLock ? "npm" : "pnpm";
  let startCommand = `${runner} run tauri:dev`;
  let scriptEvidence = "default(tauri:dev)";
  if (typeof scripts["tauri:dev"] === "string") {
    startCommand = `${runner} run tauri:dev`;
    scriptEvidence = "scripts.tauri:dev";
  } else if (typeof scripts["tauri"] === "string") {
    startCommand = `${runner} run tauri dev`;
    scriptEvidence = "scripts.tauri";
  } else if (typeof scripts.dev === "string" && scripts.dev.includes("tauri")) {
    startCommand = `${runner} run dev`;
    scriptEvidence = "scripts.dev";
  }
  const name = typeof pkg.name === "string" && pkg.name.trim().length > 0 ? pkg.name.trim() : dirName(dir);
  const evidence = [hasConf ? "src-tauri/tauri.conf.json" : "@tauri-apps/cli", scriptEvidence];
  return {
    name,
    path: dir,
    serviceType: "desktop",
    startCommand,
    venvPath: null,
    entryPoint: null,
    suggestedPort: 0,
    techStack: ["node", "tauri"],
    confidence: scriptEvidence === "default(tauri:dev)" ? 0.75 : 0.9,
    evidence
  };
}
async function detectAtInner(dir) {
  if (await isFile((0, import_node_path4.join)(dir, "pyproject.toml")) || await isFile((0, import_node_path4.join)(dir, "requirements.txt"))) {
    return [await detectPython(dir)];
  }
  if (await isFile((0, import_node_path4.join)(dir, "package.json"))) {
    const tauri = await detectTauri(dir);
    if (tauri) return [tauri];
    const detected = await detectNode(dir);
    if (detected.length > 0) return detected;
  }
  if (await isFile((0, import_node_path4.join)(dir, "Cargo.toml"))) return [await detectCargo(dir)];
  if (await isFile((0, import_node_path4.join)(dir, "go.mod"))) return [await detectGo(dir)];
  if (await isFile((0, import_node_path4.join)(dir, "pom.xml"))) return [await detectMaven(dir)];
  if (await isFile((0, import_node_path4.join)(dir, "build.gradle")) || await isFile((0, import_node_path4.join)(dir, "build.gradle.kts"))) {
    return [await detectGradle(dir)];
  }
  if (await isFile((0, import_node_path4.join)(dir, "composer.json"))) return [await detectComposer(dir)];
  if (await hasCsprojFile(dir)) return [detectDotnet(dir)];
  return [];
}
async function detectAt(dir) {
  const projects = await detectAtInner(dir);
  for (const project of projects) {
    project.name = qualifyGenericName(dir, project.name);
  }
  return projects;
}
async function hasLocalAppConfig(dir) {
  for (const file of [...VITE_CONFIG_FILES, ...NEXT_CONFIG_FILES]) {
    if (await isFile((0, import_node_path4.join)(dir, file))) return true;
  }
  return false;
}
async function hasProjectMarker(dir) {
  for (const file of PROJECT_MARKER_FILES) {
    if (await isFile((0, import_node_path4.join)(dir, file))) return true;
  }
  return hasCsprojFile(dir);
}
async function countProjectChildren(dir) {
  let entries;
  try {
    entries = await (0, import_promises3.readdir)(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  let count = 0;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (PRUNE_DIRS.has(entry.name)) continue;
    if (await hasProjectMarker((0, import_node_path4.join)(dir, entry.name))) count += 1;
  }
  return count;
}
async function isUmbrellaDir(dir, detected) {
  for (const file of WORKSPACE_MARKER_FILES) {
    if (await isFile((0, import_node_path4.join)(dir, file))) return true;
  }
  if (detected.serviceType !== "react") return false;
  const pkg = await readJson((0, import_node_path4.join)(dir, "package.json"));
  if (pkg && (pkgHasWorkspaces(pkg) || isOrchestratorWrapper(pkg))) return true;
  const scripts = pkg?.scripts;
  const dev = isRecord(scripts) ? scripts.dev : void 0;
  const devDelegates = typeof dev === "string" && dev.includes("cd ");
  return !devDelegates && !await hasLocalAppConfig(dir) && await countProjectChildren(dir) >= 2;
}
async function scanDirectory(root, options) {
  if (!await isDir(root)) {
    throw new Error(`\u8DEF\u5F84\u4E0D\u5B58\u5728\u6216\u4E0D\u662F\u76EE\u5F55: ${root}`);
  }
  const maxDepth = clampScanDepth(options?.maxDepth);
  const maxDirs = Math.max(1, Math.trunc(options?.maxDirs ?? SCAN_DEFAULT_MAX_DIRS));
  const results = [];
  let visited = 0;
  const queue = [{ dir: root, depth: 0 }];
  while (queue.length > 0) {
    const { dir, depth } = queue.pop();
    visited += 1;
    if (visited > maxDirs) {
      logger2.warn(`projectScanner \u8FBE\u5230 maxDirs \u4E0A\u9650 ${maxDirs}\uFF0C\u626B\u63CF\u4E2D\u6B62\u4E8E ${dir}`);
      break;
    }
    const detected = await detectAt(dir);
    if (detected.length > 0) {
      if (await isUmbrellaDir(dir, detected[0])) {
        logger2.debug(`projectScanner: ${dir} \u662F\u5BB9\u5668\u76EE\u5F55\uFF0C\u7EE7\u7EED\u4E0B\u94BB\u5B50\u76EE\u5F55`);
      } else {
        results.push(...detected);
        continue;
      }
    }
    if (depth >= maxDepth) continue;
    let entries;
    try {
      entries = await (0, import_promises3.readdir)(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    const subdirs = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (PRUNE_DIRS.has(entry.name)) continue;
      subdirs.push(entry.name);
    }
    subdirs.sort();
    for (const name of subdirs) {
      queue.push({ dir: (0, import_node_path4.join)(dir, name), depth: depth + 1 });
    }
  }
  return results;
}

// plugins/rune-projects/src/node/core/serviceLogs.ts
var import_node_fs5 = require("node:fs");
var import_node_path5 = require("node:path");
var logger3 = createLogger("serviceLogs");
var SERVICE_LOG_ROTATE_BYTES = 8 * 1024 * 1024;
var TAIL_CHUNK_BYTES = 64 * 1024;
function logBaseName(serviceId) {
  return serviceId.replace(/[^A-Za-z0-9._-]/g, "_");
}
function serviceLogPath(serviceId) {
  return (0, import_node_path5.join)(serviceLogDir(), `${logBaseName(serviceId)}.log`);
}
function statePathForLog(logFile) {
  return (0, import_node_path5.join)((0, import_node_path5.dirname)(logFile), `${(0, import_node_path5.basename)(logFile, ".log")}.state.json`);
}
function readServiceExitState(logFile) {
  try {
    const path = statePathForLog(logFile);
    if (!(0, import_node_fs5.existsSync)(path)) return null;
    const parsed = JSON.parse((0, import_node_fs5.readFileSync)(path, "utf-8"));
    if (typeof parsed.exitedAt !== "string") return null;
    return {
      lastExitCode: typeof parsed.lastExitCode === "number" ? parsed.lastExitCode : null,
      exitedAt: parsed.exitedAt
    };
  } catch {
    return null;
  }
}
function writeServiceExitState(logFile, state) {
  try {
    (0, import_node_fs5.mkdirSync)((0, import_node_path5.dirname)(logFile), { recursive: true });
    (0, import_node_fs5.writeFileSync)(statePathForLog(logFile), JSON.stringify(state), "utf-8");
  } catch (cause) {
    logger3.warn("\u5199\u5165\u670D\u52A1\u9000\u51FA\u72B6\u6001\u5931\u8D25:", logFile, cause);
  }
}
function stamp() {
  return (/* @__PURE__ */ new Date()).toTimeString().slice(0, 8);
}
function appendServiceLog(serviceId, line) {
  try {
    (0, import_node_fs5.mkdirSync)(serviceLogDir(), { recursive: true });
    (0, import_node_fs5.appendFileSync)(serviceLogPath(serviceId), `[${stamp()}] ${line}
`, "utf-8");
  } catch (cause) {
    logger3.warn("\u8FFD\u52A0\u670D\u52A1\u65E5\u5FD7\u5931\u8D25:", serviceId, cause);
  }
}
function readLogTail(logFile, lines) {
  if (!(0, import_node_fs5.existsSync)(logFile)) return "";
  const wanted = Math.max(1, lines);
  try {
    const fd = (0, import_node_fs5.openSync)(logFile, "r");
    try {
      const size = (0, import_node_fs5.fstatSync)(fd).size;
      const chunks = [];
      let position = size;
      let newlines = 0;
      while (position > 0 && newlines <= wanted) {
        const readSize = Math.min(TAIL_CHUNK_BYTES, position);
        position -= readSize;
        const buffer = Buffer.allocUnsafe(readSize);
        (0, import_node_fs5.readSync)(fd, buffer, 0, readSize, position);
        chunks.unshift(buffer);
        for (let index = 0; index < readSize; index += 1) {
          if (buffer[index] === 10) newlines += 1;
        }
      }
      const text = Buffer.concat(chunks).toString("utf-8");
      const all = text.split("\n");
      if (all.at(-1) === "") all.pop();
      return all.slice(-wanted).join("\n");
    } finally {
      (0, import_node_fs5.closeSync)(fd);
    }
  } catch (cause) {
    logger3.warn("\u8BFB\u53D6\u670D\u52A1\u65E5\u5FD7\u5931\u8D25:", logFile, cause);
    return "";
  }
}
function clearServiceLogs(serviceId) {
  const path = serviceLogPath(serviceId);
  if (!(0, import_node_fs5.existsSync)(path)) return;
  (0, import_node_fs5.writeFileSync)(path, "", "utf-8");
}
function removeServiceLogFiles(serviceId) {
  const logFile = serviceLogPath(serviceId);
  (0, import_node_fs5.rmSync)(logFile, { force: true });
  (0, import_node_fs5.rmSync)(`${logFile}.1`, { force: true });
  (0, import_node_fs5.rmSync)(statePathForLog(logFile), { force: true });
}

// plugins/rune-projects/src/node/core/store.ts
var import_node_fs6 = require("node:fs");
var import_node_path6 = require("node:path");
var logger4 = createLogger("store");
var dbPromise = null;
function openDb() {
  dbPromise ??= (async () => {
    const specifier = ["node", "sqlite"].join(":");
    let DatabaseSync;
    try {
      ({ DatabaseSync } = await import(
        /* @vite-ignore */
        specifier
      ));
    } catch (cause) {
      throw new Error(
        `\u5185\u7F6E\u6A21\u5757 node:sqlite \u4E0D\u53EF\u7528\uFF1Arune-projects \u9700\u8981 Node 22.13 \u53CA\u4EE5\u4E0A\uFF08\u5F53\u524D ${process.version}\uFF09\uFF0C\u8BF7\u5207\u6362\u5230\u8F83\u65B0\u7684 Node \u540E\u91CD\u5F00\u4F1A\u8BDD\u3002`,
        { cause }
      );
    }
    const dir = dataDir();
    (0, import_node_fs6.mkdirSync)(dir, { recursive: true });
    const db = new DatabaseSync(databasePath());
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA busy_timeout = 5000;");
    db.exec("PRAGMA foreign_keys = ON;");
    ensureSchema(db);
    return db;
  })();
  return dbPromise;
}
var LEGACY_COVERED_MIGRATIONS = [
  "006_projects",
  "007_project_phases",
  "008_project_code",
  "009_todo_fields",
  "010_project_phase_label",
  "012_todo_iteration",
  "013_project_root_path",
  "014_project_source",
  "015_cloud_requirement_id",
  "019_service_group_env_vars",
  "027_bugs",
  "031_github_issue_sync",
  "034_project_coding_root_dirs"
];
function ensureSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS _migrations (
      name TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      category TEXT NOT NULL DEFAULT 'work',
      color TEXT NOT NULL DEFAULT '#6366f1',
      status TEXT NOT NULL DEFAULT 'active',
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      phase TEXT NOT NULL DEFAULT 'initiation',
      code TEXT NOT NULL DEFAULT '',
      phase_label TEXT NOT NULL DEFAULT '',
      root_path TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT 'local',
      cloud_id INTEGER,
      coding_root_dirs TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_projects_code ON projects(code) WHERE code != '';
    CREATE INDEX IF NOT EXISTS idx_projects_source ON projects(source);
    CREATE INDEX IF NOT EXISTS idx_projects_cloud_id ON projects(cloud_id);
    CREATE TABLE IF NOT EXISTS todos (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      priority TEXT NOT NULL DEFAULT 'medium',
      due_date TEXT,
      completed_at TEXT,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      solution TEXT NOT NULL DEFAULT '',
      iteration_id TEXT,
      cloud_requirement_id INTEGER,
      github_issue_number INTEGER,
      github_repo_owner TEXT,
      github_repo_name TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_todos_project ON todos(project_id);
    CREATE INDEX IF NOT EXISTS idx_todos_status ON todos(status);
    CREATE INDEX IF NOT EXISTS idx_todos_due ON todos(due_date);
    CREATE TABLE IF NOT EXISTS phase_records (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      phase TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      started_at TEXT,
      completed_at TEXT,
      notes TEXT NOT NULL DEFAULT '',
      metadata TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      cloud_requirement_id INTEGER,
      UNIQUE(project_id, phase)
    );
    CREATE INDEX IF NOT EXISTS idx_phase_records_project ON phase_records(project_id);
    CREATE TABLE IF NOT EXISTS service_group_env_vars (
      id TEXT PRIMARY KEY,
      service_group_id TEXT NOT NULL,
      name TEXT NOT NULL,
      value TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(service_group_id, name)
    );
    CREATE TABLE IF NOT EXISTS global_env_vars (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      value TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS bugs (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      severity TEXT NOT NULL DEFAULT 'medium',
      status TEXT NOT NULL DEFAULT 'open',
      steps TEXT NOT NULL DEFAULT '',
      linked_todo_id TEXT,
      service_group_id TEXT,
      resolved_at TEXT,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      github_issue_number INTEGER,
      github_repo_owner TEXT,
      github_repo_name TEXT
    );
  `);
  const mark = db.prepare("INSERT OR IGNORE INTO _migrations (name) VALUES (?)");
  for (const name of LEGACY_COVERED_MIGRATIONS) mark.run(name);
}
function nowIso() {
  return (/* @__PURE__ */ new Date()).toISOString();
}
function createUuid() {
  return crypto.randomUUID();
}
function readProjectJson(projectId, fileName) {
  const path = (0, import_node_path6.join)(projectDataDir(projectId), fileName);
  if (!(0, import_node_fs6.existsSync)(path)) return null;
  try {
    return JSON.parse((0, import_node_fs6.readFileSync)(path, "utf-8"));
  } catch (cause) {
    logger4.warn("\u9879\u76EE JSON \u635F\u574F\uFF0C\u6309\u7F3A\u5931\u5904\u7406:", path, cause);
    return null;
  }
}
function writeProjectJson(projectId, fileName, value) {
  const dir = projectDataDir(projectId);
  (0, import_node_fs6.mkdirSync)(dir, { recursive: true });
  const target = (0, import_node_path6.join)(dir, fileName);
  const tmp = `${target}.tmp`;
  (0, import_node_fs6.writeFileSync)(tmp, JSON.stringify(value, null, 2), "utf-8");
  (0, import_node_fs6.renameSync)(tmp, target);
}

// plugins/rune-projects/src/node/core/services.ts
var logger5 = createLogger("services");
var MICROSERVICES_FILE = "microservices.json";
var SERVICE_GROUPS_FILE = "service_groups.json";
var TASKKILL_TIMEOUT_MS = 8e3;
var HEALTH_TIMEOUT_MS = 5e3;
var SUPERVISOR_LAUNCH_TIMEOUT_MS = 1e4;
var SUPERVISOR_SCRIPT_ENV = "RUNE_PROJECTS_SUPERVISOR_SCRIPT";
function describeError(cause) {
  return cause instanceof Error ? cause.message : String(cause);
}
function sleep2(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
function loadMicroservices(projectId) {
  return readProjectJson(projectId, MICROSERVICES_FILE) ?? [];
}
function loadServiceGroups(projectId) {
  return readProjectJson(projectId, SERVICE_GROUPS_FILE) ?? [];
}
async function mutateMicroservicesFile(projectId, mutate) {
  return withFileLock((0, import_node_path7.join)(projectDataDir(projectId), MICROSERVICES_FILE), async () => {
    const services = loadMicroservices(projectId);
    const result = mutate(services);
    writeProjectJson(projectId, MICROSERVICES_FILE, services);
    return result;
  });
}
async function mutateServiceGroupsFile(projectId, mutate) {
  return withFileLock((0, import_node_path7.join)(projectDataDir(projectId), SERVICE_GROUPS_FILE), async () => {
    const groups = loadServiceGroups(projectId);
    const result = mutate(groups);
    writeProjectJson(projectId, SERVICE_GROUPS_FILE, groups);
    return result;
  });
}
async function taskkillTree(pid) {
  await new Promise((resolve) => {
    (0, import_node_child_process2.execFile)(
      "taskkill",
      ["/PID", String(pid), "/T", "/F"],
      { encoding: "utf8", timeout: TASKKILL_TIMEOUT_MS, windowsHide: true },
      () => resolve()
    );
  });
}
async function killServiceProcessTree(pid) {
  if (!isPidAlive(pid)) return;
  if (process.platform === "win32") {
    await taskkillTree(pid);
    return;
  }
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return;
  }
  const deadline = Date.now() + 2e3;
  while (isPidAlive(pid) && Date.now() < deadline) {
    await sleep2(100);
  }
  if (!isPidAlive(pid)) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch {
  }
}
async function waitForExit(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (isPidAlive(pid) && Date.now() < deadline) {
    await sleep2(200);
  }
  return !isPidAlive(pid);
}
function normalizeMicroserviceInput(input) {
  if (input.name.trim().length === 0) throw new Error("\u670D\u52A1\u540D\u79F0\u4E0D\u80FD\u4E3A\u7A7A");
  const patch = { name: input.name.trim() };
  if (input.port !== void 0) {
    const port = typeof input.port === "number" && Number.isFinite(input.port) ? Math.trunc(input.port) : 0;
    if (port < 0 || port > 65535) throw new Error("\u7AEF\u53E3\u5FC5\u987B\u5728 0-65535 \u4E4B\u95F4");
    patch.port = port;
  }
  if (input.serviceType !== void 0) {
    patch.serviceType = input.serviceType === "fastapi" || input.serviceType === "react" || input.serviceType === "desktop" ? input.serviceType : "custom";
  }
  if (input.description !== void 0) patch.description = input.description;
  if (input.repoUrl !== void 0) patch.repoUrl = input.repoUrl;
  if (input.localPath !== void 0) patch.localPath = input.localPath;
  if (input.branch !== void 0) patch.branch = input.branch;
  if (input.startCommand !== void 0) patch.startCommand = input.startCommand;
  if (input.venvPath !== void 0) patch.venvPath = input.venvPath;
  if (input.entryPoint !== void 0) patch.entryPoint = input.entryPoint;
  if (input.shell !== void 0) patch.shell = input.shell === "powershell" ? "powershell" : "cmd";
  if (input.host !== void 0) patch.host = input.host;
  if (input.healthCheckPath !== void 0) patch.healthCheckPath = input.healthCheckPath;
  if (input.dependsOn !== void 0) patch.dependsOn = input.dependsOn;
  if (input.env !== void 0) patch.env = input.env;
  if (input.nginxConfig !== void 0) patch.nginxConfig = input.nginxConfig;
  if (input.dockerImage !== void 0) patch.dockerImage = input.dockerImage;
  if (input.dockerComposePath !== void 0) patch.dockerComposePath = input.dockerComposePath;
  if (input.containerName !== void 0) patch.containerName = input.containerName;
  if (input.environments !== void 0) patch.environments = input.environments;
  if (input.techStack !== void 0) patch.techStack = input.techStack;
  if (input.notes !== void 0) patch.notes = input.notes;
  if (input.configServiceCode !== void 0) patch.configServiceCode = input.configServiceCode;
  if (input.iamServiceCode !== void 0) patch.iamServiceCode = input.iamServiceCode;
  if (input.sortOrder !== void 0) patch.sortOrder = input.sortOrder;
  return patch;
}
function buildNewMicroservice(projectId, input) {
  const now = nowIso();
  return {
    id: createUuid(),
    projectId,
    name: "",
    description: "",
    repoUrl: "",
    localPath: "",
    branch: "",
    port: 0,
    startCommand: "",
    venvPath: "",
    entryPoint: "",
    serviceType: "custom",
    shell: "cmd",
    host: "0.0.0.0",
    healthCheckPath: "",
    dependsOn: [],
    env: {},
    nginxConfig: "",
    dockerImage: "",
    dockerComposePath: "",
    containerName: "",
    environments: [],
    techStack: [],
    status: "unknown",
    notes: "",
    configServiceCode: "",
    iamServiceCode: "",
    sortOrder: 0,
    createdAt: now,
    updatedAt: now,
    ...normalizeMicroserviceInput(input)
  };
}
function findPortListeners(port) {
  return new Promise((resolve) => {
    if (process.platform !== "win32") {
      (0, import_node_child_process2.exec)(`lsof -t -i :${port} -sTCP:LISTEN`, { timeout: 4e3 }, (error, stdout) => {
        if (error && !stdout) {
          resolve([]);
          return;
        }
        const pids = /* @__PURE__ */ new Set();
        for (const line of stdout.split(/\r?\n/)) {
          const pid = Number(line.trim());
          if (Number.isInteger(pid) && pid > 0) pids.add(pid);
        }
        const listeners = [];
        let pending = pids.size;
        if (pending === 0) {
          resolve([]);
          return;
        }
        for (const pid of pids) {
          (0, import_node_child_process2.execFile)("ps", ["-p", String(pid), "-o", "comm="], { timeout: 4e3 }, (_err, psOut) => {
            const name = (psOut ?? "").trim().split("/").at(-1) || `pid:${pid}`;
            listeners.push({ pid, name });
            pending -= 1;
            if (pending === 0) resolve(listeners);
          });
        }
      });
      return;
    }
    (0, import_node_child_process2.exec)(
      `netstat -ano -p tcp | findstr ":${port} " | findstr "LISTENING"`,
      { windowsHide: true, timeout: 4e3 },
      (error, stdout) => {
        if (error && !stdout) {
          resolve([]);
          return;
        }
        const pids = /* @__PURE__ */ new Set();
        for (const line of stdout.split(/\r?\n/)) {
          const parts = line.trim().split(/\s+/);
          const pid = Number(parts.at(-1));
          if (Number.isInteger(pid) && pid > 0) pids.add(pid);
        }
        const listeners = [];
        let pending = pids.size;
        if (pending === 0) {
          resolve([]);
          return;
        }
        for (const pid of pids) {
          (0, import_node_child_process2.execFile)(
            "tasklist",
            ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"],
            { windowsHide: true, timeout: 4e3 },
            (_err, taskOut) => {
              const first = (taskOut ?? "").split(/\r?\n/)[0]?.trim();
              if (first && first.startsWith('"')) {
                listeners.push({ pid, name: first.split('"')[1] ?? `pid:${pid}` });
              } else {
                listeners.push({ pid, name: `pid:${pid}` });
              }
              pending -= 1;
              if (pending === 0) resolve(listeners);
            }
          );
        }
      }
    );
  });
}
function waitPortFree(port) {
  return new Promise((resolve) => {
    let attempts = 0;
    const probe = () => {
      const socket = (0, import_node_net.createConnection)({ port, host: "127.0.0.1" });
      const done = (occupied) => {
        socket.destroy();
        if (!occupied) {
          resolve(true);
          return;
        }
        attempts += 1;
        if (attempts >= 25) {
          resolve(false);
          return;
        }
        setTimeout(probe, 200);
      };
      socket.once("connect", () => done(true));
      socket.once("error", () => done(false));
      socket.once("timeout", () => done(false));
      socket.setTimeout(1e3);
    };
    probe();
  });
}
function isPortServing(port) {
  return new Promise((resolve) => {
    const socket = (0, import_node_net.createConnection)({ port, host: "127.0.0.1" });
    const done = (serving) => {
      socket.destroy();
      resolve(serving);
    };
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
    socket.once("timeout", () => done(false));
    socket.setTimeout(500);
  });
}
var PORT_HOLDER_PROBE_TTL_MS = 1e4;
var portHolderCache = /* @__PURE__ */ new Map();
async function findStoppedPortHolder(port) {
  const cached = portHolderCache.get(port);
  if (cached && Date.now() - cached.at < PORT_HOLDER_PROBE_TTL_MS) return cached.holder;
  let holder = null;
  if (await isPortServing(port)) {
    try {
      const listeners = await findPortListeners(port);
      holder = listeners[0] ?? null;
    } catch {
      holder = null;
    }
  }
  portHolderCache.set(port, { at: Date.now(), holder });
  return holder;
}
function splitCommandArgs(text) {
  const args = [];
  for (const match of text.matchAll(/"([^"]*)"|(\S+)/g)) args.push(match[1] ?? match[2]);
  return args;
}
function resolvePmToNode(command) {
  const trimmed = command.trim();
  const match = /^(npm|npx|yarn|pnpm)\b\s*(.*)$/.exec(trimmed);
  if (!match) return null;
  const pm = match[1];
  const rest = match[2] ?? "";
  if (/[|&;<>]/.test(rest)) return null;
  const which = process.platform === "win32" ? "where" : "which";
  try {
    const nodePath = (0, import_node_child_process2.execSync)(`${which} node`, {
      encoding: "utf-8",
      windowsHide: true,
      timeout: 4e3
    });
    const nodeFile = nodePath.split(/\r?\n/)[0]?.trim();
    if (!nodeFile) return null;
    const nodeDir = nodeFile.slice(0, nodeFile.lastIndexOf(process.platform === "win32" ? "\\" : "/"));
    const script = pm === "npm" ? joinPath(nodeDir, "node_modules", "npm", "bin", "npm-cli.js") : pm === "npx" ? joinPath(nodeDir, "node_modules", "npm", "bin", "npx-cli.js") : pm === "yarn" ? joinPath(nodeDir, "node_modules", "yarn", "bin", "yarn.js") : joinPath(nodeDir, "node_modules", "pnpm", "bin", "pnpm.cjs");
    if (!(0, import_node_fs7.existsSync)(script)) return null;
    return { file: nodeFile, args: [script, ...splitCommandArgs(rest)] };
  } catch {
    return null;
  }
}
function joinPath(...segments) {
  let result = segments[0];
  for (const segment of segments.slice(1)) {
    result += result.endsWith("\\") || result.endsWith("/") ? segment : (process.platform === "win32" ? "\\" : "/") + segment;
  }
  return result;
}
function buildFastapiCommand(service) {
  if (!service.venvPath) throw new Error(`FastAPI \u670D\u52A1\u300C${service.name}\u300D\u7F3A\u5C11 venv \u8DEF\u5F84`);
  const python = process.platform === "win32" ? `${service.venvPath}\\Scripts\\python.exe` : `${service.venvPath}/bin/python`;
  if (!(0, import_node_fs7.existsSync)(python)) throw new Error(`venv Python \u4E0D\u5B58\u5728: ${python}`);
  const entry = service.entryPoint || "main:app";
  const host = service.host || "0.0.0.0";
  const args = [python, "-m", "uvicorn", entry, "--host", host];
  if (service.port > 0) args.push("--port", String(service.port));
  return {
    file: python,
    args: args.slice(1),
    cwd: service.localPath || void 0,
    env: { PYTHONUNBUFFERED: "1", PYTHONIOENCODING: "utf-8" }
  };
}
function buildReactOrCustomCommand(service) {
  const raw = service.serviceType === "react" ? service.startCommand || "pnpm run dev" : service.startCommand;
  if (!raw || raw.trim().length === 0) {
    throw new Error(`\u670D\u52A1\u300C${service.name}\u300D\u7F3A\u5C11\u542F\u52A8\u547D\u4EE4`);
  }
  const env = {};
  if (service.serviceType === "react" && service.port > 0) {
    env.PORT = String(service.port);
    env.HOST = service.host || "0.0.0.0";
  }
  const isWin = process.platform === "win32";
  if (isWin && service.shell === "powershell") {
    return {
      file: "powershell.exe",
      args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", raw.trim()],
      cwd: service.localPath || void 0,
      env
    };
  }
  const resolved = resolvePmToNode(raw);
  if (resolved) {
    return { file: resolved.file, args: resolved.args, cwd: service.localPath || void 0, env };
  }
  return {
    file: isWin ? "cmd.exe" : "/bin/sh",
    // Windows：整条命令外再包一层引号并原样传参（/s 让 cmd 去掉最外层引号）。否则命令里的双引号
    // 会被转义成 \"，带空格的路径、带引号的参数都启动不了
    args: isWin ? ["/d", "/s", "/c", `"${raw.trim()}"`] : ["-lc", raw.trim()],
    ...isWin ? { verbatimArgs: true } : {},
    cwd: service.localPath || void 0,
    env
  };
}
function buildCommand(service) {
  return service.serviceType === "fastapi" ? buildFastapiCommand(service) : buildReactOrCustomCommand(service);
}
function topoSort(services, targetId) {
  const byId = new Map(services.map((service) => [service.id, service]));
  const target = byId.get(targetId);
  if (!target) throw new Error(`\u670D\u52A1\u4E0D\u5B58\u5728: ${targetId}`);
  const needed = /* @__PURE__ */ new Set();
  const visit = (id, stack) => {
    if (needed.has(id)) return;
    if (stack.has(id)) throw new Error("\u670D\u52A1\u4F9D\u8D56\u5B58\u5728\u5FAA\u73AF");
    stack.add(id);
    const service = byId.get(id);
    if (!service) throw new Error(`\u4F9D\u8D56\u7684\u670D\u52A1\u4E0D\u5B58\u5728: ${id}`);
    for (const dep of service.dependsOn) visit(dep, stack);
    stack.delete(id);
    needed.add(id);
  };
  visit(targetId, /* @__PURE__ */ new Set());
  const list = [...needed].map((id) => byId.get(id));
  const ordered = [];
  const done = /* @__PURE__ */ new Set();
  let remaining = [...list];
  while (remaining.length > 0) {
    const ready = remaining.filter((service) => service.dependsOn.every((dep) => !needed.has(dep) || done.has(dep)));
    if (ready.length === 0) {
      ordered.push(...remaining);
      break;
    }
    for (const service of ready) {
      ordered.push(service);
      done.add(service.id);
    }
    remaining = list.filter((service) => !done.has(service.id));
  }
  return ordered;
}
function topoSortWithin(services) {
  const byId = new Map(services.map((service) => [service.id, service]));
  const inDegree = /* @__PURE__ */ new Map();
  for (const service of services) {
    inDegree.set(service.id, 0);
  }
  for (const service of services) {
    for (const dep of service.dependsOn) {
      if (byId.has(dep)) inDegree.set(service.id, (inDegree.get(service.id) ?? 0) + 1);
    }
  }
  const queue = services.filter((service) => (inDegree.get(service.id) ?? 0) === 0).map((service) => service.id);
  const ordered = [];
  while (queue.length > 0) {
    const id = queue.shift();
    const service = byId.get(id);
    if (service) ordered.push(service);
    for (const other of services) {
      if (other.dependsOn.includes(id)) {
        const next = (inDegree.get(other.id) ?? 0) - 1;
        inDegree.set(other.id, next);
        if (next === 0) queue.push(other.id);
      }
    }
  }
  if (ordered.length !== services.length) throw new Error("\u670D\u52A1\u4F9D\u8D56\u5B58\u5728\u5FAA\u73AF\uFF0C\u65E0\u6CD5\u6392\u5E8F\u542F\u52A8");
  return ordered;
}
function probeHealth(service) {
  if (!service.healthCheckPath || service.port <= 0) {
    return Promise.resolve("unknown");
  }
  const host = service.host === "0.0.0.0" ? "127.0.0.1" : service.host;
  return new Promise((resolve) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS);
    fetch(`http://${host}:${service.port}${service.healthCheckPath}`, { signal: controller.signal }).then((res) => {
      clearTimeout(timer);
      resolve(res.ok ? "healthy" : "unhealthy");
    }).catch(() => {
      clearTimeout(timer);
      resolve("unhealthy");
    });
  });
}
var VENV_DIR_NAMES = [".venv", "venv", "env"];
var PY_ENTRY_CANDIDATES2 = ["main.py", "app.py", "application.py", "server.py"];
var NODE_DEP_TECH2 = [
  ["react", "react"],
  ["vue", "vue"],
  ["next", "next"],
  ["nuxt", "nuxt"],
  ["vite", "vite"],
  ["express", "express"],
  ["@nestjs/core", "nestjs"]
];
async function pathExists(path) {
  try {
    await (0, import_promises4.stat)(path);
    return true;
  } catch {
    return false;
  }
}
async function readTextFile(path) {
  try {
    return await (0, import_promises4.readFile)(path, "utf-8");
  } catch {
    return null;
  }
}
function dirBaseName(path) {
  const trimmed = path.replace(/[\\/]+$/, "");
  const index = Math.max(trimmed.lastIndexOf("\\"), trimmed.lastIndexOf("/"));
  return index >= 0 ? trimmed.slice(index + 1) : trimmed;
}
function isRecord2(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function readTomlProjectName(text) {
  let inSection = false;
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (t.startsWith("[")) {
      inSection = t === "[project]" || t === "[package]";
      continue;
    }
    if (inSection) {
      const match = /^name\s*=\s*["']([^"']+)["']/.exec(t);
      if (match) return match[1];
    }
  }
  return void 0;
}
async function findVenv2(dir) {
  const pythonRel = process.platform === "win32" ? ["Scripts", "python.exe"] : ["bin", "python"];
  for (const name of VENV_DIR_NAMES) {
    const candidate = joinPath(dir, name);
    if (await pathExists(joinPath(candidate, ...pythonRel))) return candidate;
  }
  return void 0;
}
async function probePythonEntry(dir) {
  let uvicorn = false;
  for (const file of PY_ENTRY_CANDIDATES2) {
    const text = await readTextFile(joinPath(dir, file));
    if (text === null) continue;
    if (text.includes("uvicorn")) uvicorn = true;
    const framework = text.includes("FastAPI(") ? "fastapi" : text.includes("Flask(") ? "flask" : void 0;
    if (framework || text.includes("uvicorn")) {
      return { entryPoint: `${file.replace(/\.py$/, "")}:app`, framework, uvicorn };
    }
  }
  return { uvicorn };
}
async function detectFastapiAt(dir) {
  const pyproject = await readTextFile(joinPath(dir, "pyproject.toml"));
  const requirements = await readTextFile(joinPath(dir, "requirements.txt"));
  const probe = await probePythonEntry(dir);
  const techStack = ["python"];
  if (probe.framework) techStack.push(probe.framework);
  if (probe.uvicorn || (requirements ?? pyproject ?? "").toLowerCase().includes("uvicorn")) {
    techStack.push("uvicorn");
  }
  return {
    serviceType: "fastapi",
    suggestedName: (pyproject ? readTomlProjectName(pyproject) : void 0) ?? dirBaseName(dir),
    port: 8e3,
    venvPath: await findVenv2(dir),
    entryPoint: probe.entryPoint ?? "main:app",
    techStack: [...new Set(techStack)]
  };
}
async function detectReactAt(dir, pkgRaw) {
  const pkg = JSON.parse(pkgRaw);
  if (!isRecord2(pkg)) return { serviceType: "react", suggestedName: dirBaseName(dir) };
  const deps = {
    ...isRecord2(pkg.dependencies) ? pkg.dependencies : {},
    ...isRecord2(pkg.devDependencies) ? pkg.devDependencies : {}
  };
  const techStack = ["node"];
  for (const [dep, tech] of NODE_DEP_TECH2) {
    if (dep in deps) techStack.push(tech);
  }
  const port = techStack.includes("next") ? 3e3 : 5173;
  let startCommand;
  const scripts = isRecord2(pkg.scripts) ? pkg.scripts : {};
  if (typeof scripts.dev === "string") {
    const runner = await pathExists(joinPath(dir, "pnpm-lock.yaml")) ? "pnpm" : await pathExists(joinPath(dir, "yarn.lock")) ? "yarn" : await pathExists(joinPath(dir, "package-lock.json")) ? "npm" : "pnpm";
    startCommand = runner === "yarn" ? "yarn dev" : `${runner} run dev`;
  }
  const name = typeof pkg.name === "string" && pkg.name.trim().length > 0 ? pkg.name.trim() : dirBaseName(dir);
  return { serviceType: "react", suggestedName: name, port, startCommand, techStack };
}
async function detectProjectAtImpl(dir) {
  const dirStat = await (0, import_promises4.stat)(dir).catch(() => null);
  if (!dirStat?.isDirectory()) return {};
  if (await pathExists(joinPath(dir, "requirements.txt")) || await pathExists(joinPath(dir, "pyproject.toml"))) {
    return detectFastapiAt(dir);
  }
  const pkgRaw = await readTextFile(joinPath(dir, "package.json"));
  if (pkgRaw !== null) {
    try {
      return await detectReactAt(dir, pkgRaw);
    } catch {
      return { serviceType: "react", suggestedName: dirBaseName(dir) };
    }
  }
  const probe = await probePythonEntry(dir);
  if (probe.entryPoint) return detectFastapiAt(dir);
  return { serviceType: "custom", suggestedName: dirBaseName(dir) };
}
function supervisorScriptPath() {
  const override = process.env[SUPERVISOR_SCRIPT_ENV]?.trim();
  if (override) return override;
  return (0, import_node_path7.join)(distDir(), "supervisor.cjs");
}
function buildSupervisorConfig(service, built) {
  const logFile = serviceLogPath(service.id);
  (0, import_node_fs7.mkdirSync)((0, import_node_path7.dirname)(logFile), { recursive: true });
  return {
    command: { ...built, env: { ...built.env, ...service.env ?? {} } },
    serviceId: service.id,
    projectId: service.projectId,
    logFile,
    runtimeFile: serviceRuntimeFilePath()
  };
}
async function launchLocalSupervisor(config) {
  const supervisorScript = supervisorScriptPath();
  if (!(0, import_node_fs7.existsSync)(supervisorScript)) {
    throw new Error(`\u76D1\u7763\u8FDB\u7A0B\u811A\u672C\u7F3A\u5931: ${supervisorScript}\uFF08\u8BF7\u91CD\u65B0\u6784\u5EFA\u5E76\u66F4\u65B0\u63D2\u4EF6\uFF09`);
  }
  (0, import_node_fs7.mkdirSync)((0, import_node_path7.dirname)(config.logFile), { recursive: true });
  const configFile = (0, import_node_path7.join)(
    (0, import_node_path7.dirname)(config.logFile),
    `.${(0, import_node_path7.basename)(config.logFile)}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.launch.json`
  );
  const env = { ...process.env };
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = "1";
  sweepStaleLaunchConfigs((0, import_node_path7.dirname)(config.logFile));
  (0, import_node_fs7.writeFileSync)(configFile, JSON.stringify(config), "utf-8");
  try {
    return await new Promise((resolve, reject) => {
      const starter = (0, import_node_child_process2.spawn)(process.execPath, [supervisorScript, "--detach", configFile], {
        env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true
      });
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => {
        starter.kill();
        reject(new Error("\u542F\u52A8\u670D\u52A1\u76D1\u7763\u8FDB\u7A0B\u8D85\u65F6"));
      }, SUPERVISOR_LAUNCH_TIMEOUT_MS);
      starter.stdout?.on("data", (chunk) => {
        stdout += chunk.toString("utf-8");
      });
      starter.stderr?.on("data", (chunk) => {
        stderr += chunk.toString("utf-8");
      });
      starter.once("error", (error) => {
        clearTimeout(timer);
        reject(new Error(`\u542F\u52A8\u670D\u52A1\u76D1\u7763\u8FDB\u7A0B\u5931\u8D25: ${String(error)}`));
      });
      starter.once("exit", (code) => {
        clearTimeout(timer);
        const pid = Number(stdout.trim().split(/\r?\n/)[0]);
        if (code === 0 && Number.isInteger(pid) && pid > 0) {
          resolve(pid);
          return;
        }
        reject(
          new Error(
            `\u670D\u52A1\u76D1\u7763\u8FDB\u7A0B\u542F\u52A8\u5931\u8D25 (code ${code}): ${stderr.trim() || stdout.trim() || "\u65E0\u8F93\u51FA"}`
          )
        );
      });
    });
  } catch (cause) {
    (0, import_node_fs7.rmSync)(configFile, { force: true });
    throw cause;
  }
}
var LAUNCH_CONFIG_PREFIX = ".";
var LAUNCH_CONFIG_SUFFIX = ".launch.json";
var LAUNCH_CONFIG_MAX_AGE_MS = 60 * 60 * 1e3;
function sweepStaleLaunchConfigs(dir) {
  const deadline = Date.now() - LAUNCH_CONFIG_MAX_AGE_MS;
  let names;
  try {
    names = (0, import_node_fs7.readdirSync)(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.startsWith(LAUNCH_CONFIG_PREFIX) || !name.endsWith(LAUNCH_CONFIG_SUFFIX)) continue;
    const path = (0, import_node_path7.join)(dir, name);
    try {
      if ((0, import_node_fs7.statSync)(path).mtimeMs < deadline) (0, import_node_fs7.unlinkSync)(path);
    } catch {
    }
  }
}
async function launchServiceSupervisor(service, built) {
  const config = buildSupervisorConfig(service, built);
  const endpoint = await availableLaunchEndpoint();
  if (endpoint) {
    try {
      return await requestRemoteLaunch(config, endpoint);
    } catch (cause) {
      logger5.warn(
        `\u7ECF${endpoint.owner === "daemon" ? "\u5B88\u62A4\u8FDB\u7A0B" : "\u6269\u5C55\u5BBF\u4E3B"}\u62C9\u8D77\u5931\u8D25\uFF0C\u9000\u56DE\u672C\u8FDB\u7A0B\u62C9\u8D77:`,
        describeError(cause)
      );
    }
  }
  return launchLocalSupervisor(config);
}
async function availableLaunchEndpoint() {
  const live = () => {
    const endpoint = readLaunchEndpoint();
    return endpoint && endpoint.pid !== process.pid && isPidAlive(endpoint.pid) ? endpoint : null;
  };
  const current = live();
  if (current || !daemonEnabled()) return current;
  try {
    await ensureDaemon();
  } catch (cause) {
    logger5.warn("\u5B88\u62A4\u8FDB\u7A0B\u62C9\u8D77\u5931\u8D25\uFF0C\u9000\u56DE\u672C\u8FDB\u7A0B\u62C9\u8D77:", describeError(cause));
    return null;
  }
  return live();
}
function isServiceActive(serviceId) {
  return evaluateRuntimeRecord(loadServiceRuntimeStore()[serviceId]) !== "stopped";
}
function serviceOwner(record) {
  if (!record || evaluateRuntimeRecord(record) === "stopped") return void 0;
  return record.ownerPid === record.pid ? "plugin" : "external";
}
async function startOne(service, force) {
  await mutateServiceRuntimeRecords((records) => {
    const derived = evaluateRuntimeRecord(records[service.id]);
    if (derived === "running") {
      throw new Error(
        `ALREADY_RUNNING::${JSON.stringify({ serviceId: service.id, pid: records[service.id]?.pid ?? 0 })}\uFF08\u670D\u52A1\u5DF2\u5728\u8FD0\u884C\uFF0C\u53EF\u80FD\u7531\u5176\u4ED6\u4F1A\u8BDD\u6216\u8FDB\u7A0B\u542F\u52A8\uFF09`
      );
    }
    if (derived === "starting") {
      throw new Error(
        `ALREADY_RUNNING::${JSON.stringify({ serviceId: service.id, pid: 0 })}\uFF08\u670D\u52A1\u6B63\u5728\u542F\u52A8\u4E2D\uFF09`
      );
    }
    records[service.id] = {
      pid: 0,
      ownerPid: process.pid,
      startedAt: nowIso(),
      serviceId: service.id,
      projectId: service.projectId
    };
  });
  try {
    if (service.port > 0) {
      const listeners = await findPortListeners(service.port);
      if (listeners.length > 0) {
        if (!force) {
          throw new Error(
            `PORT_BUSY::${JSON.stringify({ port: service.port, processes: listeners })}\uFF08\u7AEF\u53E3 ${service.port} \u88AB\u5360\u7528\uFF0C\u5DF2\u53D6\u6D88\u542F\u52A8\uFF1B\u53EF\u5F3A\u5236\u542F\u52A8\uFF09`
          );
        }
        for (const listener of listeners) {
          await killServiceProcessTree(listener.pid);
        }
        const freed = await waitPortFree(service.port);
        if (!freed) throw new Error(`\u7AEF\u53E3 ${service.port} \u65E0\u6CD5\u91CA\u653E\uFF0C\u542F\u52A8\u5931\u8D25`);
      }
    }
    const built = buildCommand(service);
    const pid = await launchServiceSupervisor(service, built);
    await mutateServiceRuntimeRecords((records) => {
      records[service.id] = {
        pid,
        ownerPid: pid,
        startedAt: nowIso(),
        serviceId: service.id,
        projectId: service.projectId
      };
    });
    logger5.debug("service started:", service.name, `pid=${pid}`);
  } catch (cause) {
    await mutateServiceRuntimeRecords((records) => {
      const record = records[service.id];
      if (record && record.pid === 0 && record.ownerPid === process.pid) {
        delete records[service.id];
      }
    }).catch(() => void 0);
    throw cause;
  }
}
async function startMicroservice(projectId, serviceId, force = false) {
  const services = loadMicroservices(projectId);
  const chain = topoSort(services, serviceId);
  const started = [];
  for (const service of chain) {
    if (isServiceActive(service.id)) continue;
    await startOne(service, force);
    started.push(service.name);
  }
  return started;
}
async function stopMicroservice(serviceId) {
  const record = loadServiceRuntimeStore()[serviceId];
  const derived = evaluateRuntimeRecord(record);
  if (derived === "stopped") {
    if (record) {
      await mutateServiceRuntimeRecords((records) => {
        if (evaluateRuntimeRecord(records[serviceId]) === "stopped") {
          delete records[serviceId];
        }
      }).catch(() => void 0);
    }
    return;
  }
  const targetPid = record.pid;
  const pluginOwned = record.ownerPid === targetPid;
  if (pluginOwned) appendServiceLog(serviceId, "===== \u670D\u52A1\u505C\u6B62 =====");
  await killServiceProcessTree(targetPid);
  await waitForExit(targetPid, TASKKILL_TIMEOUT_MS);
  await mutateServiceRuntimeRecords((records) => {
    const current = records[serviceId];
    if (current && current.pid === targetPid && !isPidAlive(targetPid)) {
      delete records[serviceId];
    }
  }).catch(() => void 0);
  if (pluginOwned) writeServiceExitState(serviceLogPath(serviceId), { lastExitCode: null, exitedAt: nowIso() });
}
async function restartMicroservice(projectId, serviceId) {
  const service = loadMicroservices(projectId).find((item) => item.id === serviceId);
  await stopMicroservice(serviceId);
  if (service && service.port > 0) {
    const freed = await waitPortFree(service.port);
    if (!freed) {
      let hint = "";
      try {
        const listeners = await findPortListeners(service.port);
        if (listeners.length > 0) {
          hint = `\uFF08\u5360\u7528\u8005: ${listeners.map((l) => `PID ${l.pid} ${l.name}`).join("\u3001")}\uFF1B\u5B83\u4E0D\u5C5E\u4E8E\u672C\u670D\u52A1\uFF0C\u9700\u5148\u505C\u6B62\u5360\u7528\u8005\u518D\u91CD\u542F\uFF09`;
        }
      } catch {
      }
      throw new Error(`\u7AEF\u53E3 ${service.port} \u672A\u80FD\u91CA\u653E\uFF0C\u91CD\u542F\u5931\u8D25${hint}`);
    }
  } else {
    await sleep2(1e3);
  }
  return startMicroservice(projectId, serviceId, true);
}
async function startMany(services, force) {
  const result = { started: [], failed: [] };
  for (const service of services) {
    if (isServiceActive(service.id)) continue;
    try {
      await startOne(service, force);
      result.started.push(service.name);
    } catch (cause) {
      result.failed.push({ name: service.name, error: describeError(cause) });
    }
  }
  return result;
}
async function startAllServices(projectId, force = false) {
  const services = await listMicroservices(projectId);
  let ordered;
  try {
    ordered = topoSortWithin(services);
  } catch (cause) {
    logger5.warn("\u9879\u76EE\u670D\u52A1\u4F9D\u8D56\u5B58\u5728\u5FAA\u73AF\uFF0C\u6309\u767B\u8BB0\u987A\u5E8F\u542F\u52A8:", describeError(cause));
    ordered = services;
  }
  return startMany(ordered, force);
}
async function stopAllServices(projectId) {
  const store = loadServiceRuntimeStore();
  const scope = projectId ? new Set((await listMicroservices(projectId)).map((service) => service.id)) : null;
  const targets = Object.values(store).filter(
    (record) => evaluateRuntimeRecord(record) !== "stopped" && (!scope || scope.has(record.serviceId))
  );
  await Promise.all(targets.map((record) => stopMicroservice(record.serviceId)));
  return targets;
}
async function getStatuses(projectId) {
  const services = await listMicroservices(projectId);
  const store = loadServiceRuntimeStore();
  return Promise.all(
    services.map(async (service) => {
      const record = store[service.id];
      const derived = evaluateRuntimeRecord(record);
      if (derived === "stopped") {
        const exitState = readServiceExitState(serviceLogPath(service.id));
        const status = {
          id: service.id,
          name: service.name,
          status: "stopped",
          pid: null,
          healthStatus: "unknown",
          ...exitState ? { lastExitCode: exitState.lastExitCode } : {},
          portHeldBy: null
        };
        if (service.port > 0) {
          const holder = await findStoppedPortHolder(service.port);
          if (holder) status.portHeldBy = holder;
        }
        return status;
      }
      const health = await probeHealth(service);
      return {
        id: service.id,
        name: service.name,
        status: "running",
        pid: record.pid > 0 ? record.pid : null,
        lastExitCode: null,
        healthStatus: derived === "running" ? health : "unknown",
        owner: serviceOwner(record)
      };
    })
  );
}
async function getQuickStatuses(projectId) {
  const store = loadServiceRuntimeStore();
  return (await listMicroservices(projectId)).map((service) => {
    const record = store[service.id];
    if (evaluateRuntimeRecord(record) === "stopped") {
      return {
        id: service.id,
        name: service.name,
        status: "stopped",
        pid: null,
        healthStatus: "unknown",
        portHeldBy: null
      };
    }
    return {
      id: service.id,
      name: service.name,
      status: "running",
      pid: record.pid > 0 ? record.pid : null,
      lastExitCode: null,
      healthStatus: "unknown",
      owner: serviceOwner(record)
    };
  });
}
async function readRecentLogs(serviceId, lines) {
  return readLogTail(serviceLogPath(serviceId), lines);
}
async function clearLogs(serviceId) {
  clearServiceLogs(serviceId);
}
async function listMicroservices(projectId) {
  return loadMicroservices(projectId).sort(
    (a, b) => a.sortOrder - b.sortOrder || a.createdAt.localeCompare(b.createdAt)
  );
}
async function createMicroservice(projectId, input) {
  const service = buildNewMicroservice(projectId, input);
  await mutateMicroservicesFile(projectId, (services) => {
    services.push(service);
  });
  return service;
}
async function updateMicroservice(projectId, id, input) {
  return mutateMicroservicesFile(projectId, (services) => {
    const index = services.findIndex((service) => service.id === id);
    if (index < 0) throw new Error(`\u670D\u52A1\u4E0D\u5B58\u5728: ${id}`);
    const existing = services[index];
    const patch = normalizeMicroserviceInput(input);
    const merged = { ...existing, ...patch, updatedAt: nowIso() };
    if (merged.serviceType !== existing.serviceType) {
      if (merged.serviceType === "fastapi") merged.startCommand = "";
      else {
        merged.venvPath = "";
        merged.entryPoint = "";
      }
    }
    services[index] = merged;
    return merged;
  });
}
async function deleteMicroservice(projectId, id) {
  await mutateMicroservicesFile(projectId, (services) => {
    const index = services.findIndex((service) => service.id === id);
    if (index >= 0) services.splice(index, 1);
  });
  await mutateServiceGroupsFile(projectId, (groups) => {
    for (const group of groups) {
      if (group.serviceIds.includes(id)) {
        group.serviceIds = group.serviceIds.filter((serviceId) => serviceId !== id);
      }
    }
  });
  await stopMicroservice(id);
  removeServiceLogFiles(id);
}
async function importBatch(projectId, inputs, skipDuplicates) {
  return mutateMicroservicesFile(projectId, (services) => {
    const result = {
      total: inputs.length,
      imported: 0,
      importedIds: [],
      skipped: 0,
      errors: []
    };
    const names = new Set(services.map((service) => service.name));
    for (const input of inputs) {
      if (input.name.trim().length === 0) continue;
      if (skipDuplicates !== false && names.has(input.name.trim())) {
        result.skipped += 1;
        continue;
      }
      try {
        const service = buildNewMicroservice(projectId, input);
        services.push(service);
        names.add(service.name);
        result.imported += 1;
        result.importedIds.push(service.id);
      } catch (cause) {
        result.errors.push(`${input.name}: ${describeError(cause)}`);
      }
    }
    return result;
  });
}
async function detectProjectAt(path) {
  try {
    return await detectProjectAtImpl(path);
  } catch (cause) {
    logger5.warn("detectProjectAt \u63A2\u6D4B\u5931\u8D25:", path, describeError(cause));
    return {};
  }
}
async function scanDirectoryForProjects(rootPath, maxDepth) {
  return scanDirectory(rootPath, { maxDepth });
}
async function listServiceGroups(projectId) {
  return loadServiceGroups(projectId).sort((a, b) => a.sortOrder - b.sortOrder);
}
async function createServiceGroup(projectId, input) {
  if (input.name.trim().length === 0) throw new Error("\u670D\u52A1\u7EC4\u540D\u79F0\u4E0D\u80FD\u4E3A\u7A7A");
  const now = nowIso();
  const group = {
    id: createUuid(),
    projectId,
    name: input.name.trim(),
    englishName: input.englishName ?? "",
    description: input.description ?? "",
    localPath: input.localPath ?? "",
    repoUrl: input.repoUrl ?? "",
    serviceIds: input.serviceIds ?? [],
    configServiceCodes: input.configServiceCodes ?? [],
    nginxConfig: input.nginxConfig ?? "",
    environments: input.environments ?? [],
    routingRules: input.routingRules ?? [],
    nginxOverrides: input.nginxOverrides ?? [],
    ...input.deploy ? { deploy: input.deploy } : {},
    sortOrder: input.sortOrder ?? 0,
    color: input.color ?? null,
    icon: input.icon ?? null,
    createdAt: now,
    updatedAt: now
  };
  await mutateServiceGroupsFile(projectId, (groups) => {
    if (input.sortOrder === void 0) {
      group.sortOrder = groups.length;
    }
    groups.push(group);
  });
  return group;
}
async function updateServiceGroup(projectId, id, input) {
  return mutateServiceGroupsFile(projectId, (groups) => {
    const index = groups.findIndex((group) => group.id === id);
    if (index < 0) throw new Error(`\u670D\u52A1\u7EC4\u4E0D\u5B58\u5728: ${id}`);
    const merged = {
      ...groups[index],
      ...input,
      name: input.name.trim(),
      id,
      projectId,
      updatedAt: nowIso()
    };
    groups[index] = merged;
    return merged;
  });
}
async function deleteServiceGroup(projectId, id) {
  await mutateServiceGroupsFile(projectId, (groups) => {
    const index = groups.findIndex((item) => item.id === id);
    if (index >= 0) groups.splice(index, 1);
  });
}
async function startServiceSet(projectId, serviceIds, force = false) {
  const wanted = new Set(serviceIds);
  const services = (await listMicroservices(projectId)).filter((service) => wanted.has(service.id));
  return startMany(topoSortWithin(services), force);
}
async function stopServiceSet(serviceIds) {
  for (const serviceId of serviceIds) {
    await stopMicroservice(serviceId);
  }
}
async function startServiceGroup(projectId, groupId, force = false) {
  const group = (await listServiceGroups(projectId)).find((item) => item.id === groupId);
  if (!group) throw new Error(`\u670D\u52A1\u7EC4\u4E0D\u5B58\u5728: ${groupId}`);
  return startServiceSet(projectId, group.serviceIds, force);
}
async function stopServiceGroup(projectId, groupId) {
  const group = (await listServiceGroups(projectId)).find((item) => item.id === groupId);
  if (!group) throw new Error(`\u670D\u52A1\u7EC4\u4E0D\u5B58\u5728: ${groupId}`);
  await stopServiceSet(group.serviceIds);
}
async function restartServiceGroup(projectId, groupId) {
  await stopServiceGroup(projectId, groupId);
  await sleep2(1e3);
  return startServiceGroup(projectId, groupId, true);
}

// plugins/rune-projects/src/node/core/userEnv.ts
var import_node_child_process3 = require("node:child_process");
var import_node_fs8 = require("node:fs");
var import_node_path8 = require("node:path");
var import_node_util2 = require("node:util");
var execFileAsync = (0, import_node_util2.promisify)(import_node_child_process3.execFile);
var POWERSHELL_SCRIPT = `
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'
$option = [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames
$system = @{}
$user = @{}
$machine = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey('SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment')
foreach ($name in $machine.GetValueNames()) {
  $value = $machine.GetValue($name, $null, $option)
  if ($value -is [string]) { $system[$name] = $value }
}
$currentUser = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment')
foreach ($name in $currentUser.GetValueNames()) {
  $value = $currentUser.GetValue($name, $null, $option)
  if ($value -is [string]) { $user[$name] = $value }
}
@{ system = $system; user = $user } | ConvertTo-Json -Compress -Depth 3
`;
async function readWindowsEnvironment() {
  const exe = (0, import_node_path8.join)(
    process.env.SYSTEMROOT?.trim() || "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe"
  );
  const encoded = Buffer.from(POWERSHELL_SCRIPT, "utf16le").toString("base64");
  try {
    const { stdout } = await execFileAsync(
      exe,
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
      { windowsHide: true, timeout: 2e4, maxBuffer: 4 * 1024 * 1024, encoding: "utf8" }
    );
    const parsed = JSON.parse(stdout.replace(/^\uFEFF/, ""));
    if (!parsed.system || !parsed.user || typeof parsed.system !== "object" || typeof parsed.user !== "object") {
      return null;
    }
    return { system: parsed.system, user: parsed.user };
  } catch {
    return null;
  }
}
function composeWindowsEnvironment(system, user) {
  const composed = /* @__PURE__ */ new Map();
  for (const [name, value] of Object.entries(system)) composed.set(name.toLowerCase(), { name, value });
  for (const [name, value] of Object.entries(user)) {
    const key = name.toLowerCase();
    const existing = composed.get(key);
    composed.set(key, {
      name,
      value: key === "path" && existing ? `${existing.value};${value}` : value
    });
  }
  return composed;
}
function expandWindowsValue(value, composed) {
  let current = value;
  for (let pass = 0; pass < 10 && /%[^%]+%/.test(current); pass += 1) {
    const next = current.replace(/%([^%]+)%/g, (match, name) => {
      const inherited = process.env[name];
      if (inherited !== void 0) return inherited;
      return composed.get(name.toLowerCase())?.value ?? match;
    });
    if (next === current) break;
    current = next;
  }
  return current;
}
function readAncestorEnvironment() {
  let pid = process.pid;
  let best = null;
  for (let depth = 0; depth < 5; depth += 1) {
    let parent;
    try {
      const match = /^PPid:\s+(\d+)/m.exec((0, import_node_fs8.readFileSync)(`/proc/${pid}/status`, "utf8"));
      parent = Number(match?.[1]);
    } catch {
      break;
    }
    if (!Number.isInteger(parent) || parent <= 1) break;
    pid = parent;
    try {
      const entries = {};
      for (const item of (0, import_node_fs8.readFileSync)(`/proc/${pid}/environ`, "utf8").split("\0")) {
        const index = item.indexOf("=");
        if (index > 0) entries[item.slice(0, index)] = item.slice(index + 1);
      }
      if (!best || Object.keys(entries).length > Object.keys(best).length) best = entries;
    } catch {
      break;
    }
  }
  return best;
}
async function fullUserEnvironment() {
  if (process.platform === "win32") {
    const hives = await readWindowsEnvironment();
    if (!hives) return null;
    const composed = composeWindowsEnvironment(hives.system, hives.user);
    return Object.fromEntries(
      [...composed.values()].map(({ name, value }) => [name, expandWindowsValue(value, composed)])
    );
  }
  if (process.platform === "linux") return readAncestorEnvironment();
  return null;
}
async function mergeUserEnvironment() {
  const full = await fullUserEnvironment();
  for (const [name, value] of Object.entries(full ?? {})) {
    if (process.env[name] === void 0) process.env[name] = value;
  }
}

// plugins/rune-projects/src/node/core/gh.ts
var import_node_child_process4 = require("node:child_process");
var DEFAULT_TIMEOUT_MS = 3e4;
var MAX_OUTPUT_BYTES = 32 * 1024 * 1024;
var COMMAND_ENV = "RUNE_PROJECTS_GH_CMD";
var GhError = class extends Error {
  /** GitHub HTTP 状态码；本机找不到 gh、超时等非 HTTP 失败为 null */
  status;
  constructor(message, status = null) {
    super(message);
    this.name = "GhError";
    this.status = status;
  }
};
var runnerOverride = null;
function baseCommand() {
  const configured = process.env[COMMAND_ENV]?.trim();
  if (!configured) return { file: "gh", args: [] };
  const tokens = [...configured.matchAll(/"([^"]*)"|(\S+)/g)].map((match) => match[1] ?? match[2] ?? "");
  const [file, ...args] = tokens;
  return file ? { file, args } : { file: "gh", args: [] };
}
function describeStatus(status, detail) {
  const code = status === null ? "" : `\uFF08${status}\uFF09`;
  const upstream = detail ? `\uFF1A${detail}` : "";
  switch (status) {
    case 401:
      return `GitHub \u9274\u6743\u5931\u8D25${code}${upstream}\u3002\u8BF7\u5148\u6267\u884C gh auth login`;
    case 403:
      return `GitHub \u62D2\u7EDD\u8BBF\u95EE${code}${upstream}\u3002\u5F53\u524D\u8D26\u53F7\u6743\u9650\u4E0D\u8DB3\uFF0C\u6216\u8BE5\u64CD\u4F5C\u53D7\u5206\u652F\u4FDD\u62A4/\u73AF\u5883\u4FDD\u62A4\u89C4\u5219\u9650\u5236`;
    case 404:
      return `GitHub \u4E0A\u627E\u4E0D\u5230\u8BE5\u8D44\u6E90${code}${upstream}\u3002\u540D\u79F0\u53EF\u80FD\u4E0D\u5B58\u5728\uFF0C\u6216\u5F53\u524D\u8D26\u53F7\u65E0\u6743\u8BBF\u95EE`;
    case 409:
    case 422:
      return `GitHub \u62D2\u7EDD\u4E86\u8FD9\u6B21\u64CD\u4F5C${code}${upstream}`;
    default:
      return `GitHub \u8C03\u7528\u5931\u8D25${code}${upstream}`;
  }
}
function translateGhFailure(text) {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0 && !/^Command failed:/i.test(line));
  const status = /HTTP\s+(\d{3})/.exec(lines.join(" "));
  const code = status ? Number(status[1]) : null;
  const detail = lines.map((line) => line.replace(/^gh:\s*/i, "")).map((line) => code === null ? line : line.replace(new RegExp(`^.*?HTTP\\s+${code}:\\s*`), "")).map((line) => code === null ? line : line.replace(new RegExp(`\\s*\\(HTTP\\s+${code}\\)\\s*$`), "")).map((line) => line.replace(/\s*\(https?:\/\/\S+\)\s*$/, "")).filter((line) => line.length > 0).join("\uFF1B");
  return new GhError(describeStatus(code, detail), code);
}
async function execGh(request) {
  const { file, args: prefix } = baseCommand();
  const timeoutMs = request.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    const child = (0, import_node_child_process4.execFile)(
      file,
      [...prefix, ...request.args],
      {
        timeout: timeoutMs,
        maxBuffer: MAX_OUTPUT_BYTES,
        windowsHide: true,
        encoding: "utf8",
        env: { ...process.env, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" }
      },
      (error, stdout) => {
        if (!error) {
          resolve(stdout);
          return;
        }
        if (error.code === "ENOENT") {
          reject(
            new GhError(
              "\u672A\u627E\u5230 GitHub CLI\uFF08gh\uFF09\uFF1A\u8BF7\u5B89\u88C5 https://cli.github.com \u5E76\u6267\u884C gh auth login\uFF1B\u4E0D\u5728 PATH \u4E0A\u65F6\u53EF\u7528\u73AF\u5883\u53D8\u91CF RUNE_PROJECTS_GH_CMD \u6307\u5B9A\u547D\u4EE4"
            )
          );
          return;
        }
        if (error.killed) {
          reject(new GhError(`\u8C03\u7528 gh \u8D85\u65F6\uFF08${timeoutMs}ms\uFF09\uFF1A${request.args.join(" ")}`));
          return;
        }
        const stderr = `${error.stderr ?? ""}`.trim();
        const withoutCommand = error.message.split("\n").slice(1).join("\n").trim();
        reject(translateGhFailure(stderr || withoutCommand || error.message));
      }
    );
    child.stdin?.on("error", () => void 0);
    child.stdin?.end(request.stdin ?? "");
  });
}
async function runGh(request) {
  return runnerOverride ? runnerOverride(request) : execGh(request);
}
async function ghApi(path, options = {}) {
  const method = options.method ?? "GET";
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(options.query ?? {})) {
    if (value !== void 0 && value !== "") query.set(key, String(value));
  }
  const search = query.toString();
  const args = ["api", search ? `${path}?${search}` : path, "-H", "Accept: application/vnd.github+json"];
  if (method !== "GET") args.push("-X", method);
  if (options.body !== void 0) args.push("--input", "-");
  const stdout = await runGh({
    args,
    stdin: options.body === void 0 ? void 0 : JSON.stringify(options.body),
    timeoutMs: options.timeoutMs
  });
  if (options.raw) return stdout;
  const text = stdout.trim();
  if (text.length === 0) return null;
  try {
    return JSON.parse(text);
  } catch {
    throw new GhError(`GitHub \u8FD4\u56DE\u4E86\u65E0\u6CD5\u89E3\u6790\u7684\u5185\u5BB9\uFF1A${text.slice(0, 200)}`);
  }
}

// plugins/rune-projects/src/node/core/phases.ts
var PROJECT_PHASES = ["initiation", "requirements", "development", "testing"];
var LEGACY_PHASES = [
  "initiation",
  "requirements",
  "design",
  "environment",
  "development",
  "testing",
  "staging",
  "monitoring",
  "retrospective"
];
function isProjectPhase(phase) {
  return PROJECT_PHASES.includes(phase);
}
function assertProjectPhase(phase) {
  if (!isProjectPhase(phase)) {
    throw new Error(`\u975E\u6CD5\u9879\u76EE\u9636\u6BB5: ${phase}\uFF08\u4EC5\u63A5\u53D7 ${PROJECT_PHASES.join("/")}\uFF09`);
  }
  return phase;
}

// plugins/rune-projects/src/node/core/projects.ts
function mapProject(row) {
  return {
    id: row.id,
    name: row.name,
    code: row.code,
    description: row.description,
    category: row.category === "life" ? "life" : "work",
    color: row.color,
    status: row.status === "deleted" ? "deleted" : "active",
    phaseLabel: row.phase_label,
    rootPath: row.root_path,
    sortOrder: row.sort_order,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}
async function ensurePhaseRecords(projectId) {
  const db = await openDb();
  const now = nowIso();
  const existing = db.prepare("SELECT phase FROM phase_records WHERE project_id = ?").all(projectId);
  const have = new Set(existing.map((item) => item.phase));
  const insert = db.prepare(
    "INSERT INTO phase_records (id, project_id, phase, status, started_at, completed_at, notes, metadata, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
  );
  for (const phase of LEGACY_PHASES) {
    if (have.has(phase)) continue;
    insert.run(
      createUuid(),
      projectId,
      phase,
      phase === "initiation" ? "active" : "pending",
      phase === "initiation" ? now : null,
      null,
      "",
      "{}",
      now,
      now
    );
  }
}
async function listProjects() {
  const db = await openDb();
  const rows = db.prepare(
    `SELECT id, name, code, description, category, color, status, phase, phase_label, root_path,
              sort_order, source, cloud_id, created_at, updated_at
       FROM projects WHERE status != 'deleted' ORDER BY sort_order ASC, created_at DESC`
  ).all();
  return rows.map(mapProject);
}
async function createProject(input) {
  const db = await openDb();
  const name = input.name.trim();
  if (name.length === 0) throw new Error("\u9879\u76EE\u540D\u79F0\u4E0D\u80FD\u4E3A\u7A7A");
  const code = (input.code ?? "").trim();
  if (code) {
    if (!/^[A-Za-z0-9-]+$/.test(code)) throw new Error("\u9879\u76EE\u4EE3\u53F7\u4EC5\u5141\u8BB8\u5B57\u6BCD\u3001\u6570\u5B57\u4E0E\u8FDE\u5B57\u7B26");
    const dup = db.prepare("SELECT id FROM projects WHERE code = ? AND status != 'deleted' LIMIT 1").get(code);
    if (dup) throw new Error(`\u9879\u76EE\u4EE3\u53F7\u5DF2\u88AB\u4F7F\u7528: ${code}`);
  }
  const id = createUuid();
  const now = nowIso();
  const rootPath = input.rootPath?.trim() ?? "";
  db.prepare(
    "INSERT INTO projects (id, name, code, description, category, color, status, phase, phase_label, root_path, sort_order, source, cloud_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'active', 'initiation', ?, ?, 0, 'local', NULL, ?, ?)"
  ).run(
    id,
    name,
    code,
    input.description ?? "",
    input.category === "life" ? "life" : "work",
    input.color ?? "#6366f1",
    input.phaseLabel ?? "",
    rootPath,
    now,
    now
  );
  await ensurePhaseRecords(id);
  return {
    id,
    name,
    code,
    description: input.description ?? "",
    category: input.category === "life" ? "life" : "work",
    color: input.color ?? "#6366f1",
    status: "active",
    phaseLabel: input.phaseLabel ?? "",
    rootPath: input.rootPath?.trim() ?? "",
    sortOrder: 0,
    createdAt: now,
    updatedAt: now
  };
}
async function updateProject(id, patch) {
  const phase = patch.phase === void 0 ? void 0 : assertProjectPhase(patch.phase);
  const db = await openDb();
  if (patch.code !== void 0 && patch.code !== null) {
    const code = patch.code.trim();
    if (code) {
      if (!/^[A-Za-z0-9-]+$/.test(code)) throw new Error("\u9879\u76EE\u4EE3\u53F7\u4EC5\u5141\u8BB8\u5B57\u6BCD\u3001\u6570\u5B57\u4E0E\u8FDE\u5B57\u7B26");
      const dup = db.prepare("SELECT id FROM projects WHERE code = ? AND id != ? AND status != 'deleted' LIMIT 1").get(code, id);
      if (dup) throw new Error(`\u9879\u76EE\u4EE3\u53F7\u5DF2\u88AB\u4F7F\u7528: ${code}`);
    }
  }
  const sets = [];
  const values = [];
  const push = (column, value) => {
    sets.push(`${column} = ?`);
    values.push(value);
  };
  if (patch.name !== void 0) push("name", patch.name.trim());
  if (patch.code !== void 0) push("code", patch.code === null ? "" : patch.code.trim());
  if (patch.description !== void 0) push("description", patch.description);
  if (patch.category !== void 0) push("category", patch.category === "life" ? "life" : "work");
  if (patch.color !== void 0) push("color", patch.color);
  if (patch.phaseLabel !== void 0) push("phase_label", patch.phaseLabel);
  if (patch.rootPath !== void 0) push("root_path", patch.rootPath);
  if (phase !== void 0) push("phase", phase);
  if (sets.length === 0) return;
  push("updated_at", nowIso());
  db.prepare(`UPDATE projects SET ${sets.join(", ")} WHERE id = ?`).run(...values, id);
}
async function deleteProject(id) {
  const db = await openDb();
  db.prepare("UPDATE projects SET status = 'deleted', updated_at = ? WHERE id = ?").run(nowIso(), id);
}

// plugins/rune-projects/src/node/core/lookup.ts
function pick(items, idOrName, kind) {
  const wanted = idOrName.trim();
  if (wanted.length === 0) throw new Error(`${kind}\u6807\u8BC6\u4E0D\u80FD\u4E3A\u7A7A`);
  const byId = items.find((item) => item.id === wanted);
  if (byId) return byId;
  const lower = wanted.toLowerCase();
  const byName = items.filter((item) => item.name.toLowerCase() === lower);
  if (byName.length === 1) return byName[0];
  if (byName.length > 1) {
    throw new Error(
      `${kind}\u540D\u300C${wanted}\u300D\u4E0D\u552F\u4E00\uFF0C\u8BF7\u6539\u7528 id\uFF1A${byName.map((item) => `${item.name}(${item.id})`).join("\u3001")}`
    );
  }
  const available = items.map((item) => item.name).join("\u3001");
  throw new Error(`\u672A\u627E\u5230${kind}\u300C${wanted}\u300D${available ? `\u3002\u53EF\u7528\uFF1A${available}` : "\uFF08\u5F53\u524D\u4E3A\u7A7A\uFF09"}`);
}
async function resolveProject(idOrName) {
  return pick(await listProjects(), idOrName, "\u9879\u76EE");
}
async function resolveServiceGroup(projectId, idOrName) {
  return pick(await listServiceGroups(projectId), idOrName, "\u670D\u52A1\u7EC4");
}

// plugins/rune-projects/src/node/core/workflow.ts
function parseWorkflowConfig(yamlText) {
  const triggerBranches = extractTriggerBranches(yamlText);
  const environments = parseEnvironmentMapping(yamlText).map(
    (env) => env.parsed && env.branches.length === 0 && triggerBranches.length > 0 ? { ...env, branches: [...triggerBranches] } : env
  );
  return {
    environments,
    secrets: extractSecretsRefs(yamlText),
    variables: extractVariablesRefs(yamlText)
  };
}
function extractTriggerBranches(text) {
  const branches = [];
  let inOnPushBranches = false;
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\s+$/, "");
    if (/^\s*on\s*:/.test(line)) continue;
    if (/^\s+push\s*:/.test(line)) continue;
    if (/^\s+branches\s*:/.test(line)) {
      inOnPushBranches = true;
      const rest = line.replace(/^\s*branches\s*:\s*/, "").trim();
      if (rest.startsWith("[")) {
        for (const item of rest.replace(/[[\]'"]/g, "").split(",")) {
          const name = item.trim();
          if (name) branches.push(name);
        }
      }
      continue;
    }
    if (inOnPushBranches) {
      if (/^\s+-\s+/.test(line)) {
        const name = line.replace(/^\s*-\s*/, "").trim().replace(/'/g, "").replace(/"/g, "");
        if (name) branches.push(name);
      } else if (/^\s{0,4}\S/.test(line) && !/^\s*-/.test(line)) {
        break;
      }
    }
  }
  return branches;
}
function parseEnvironmentMapping(text) {
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const trimmed = line.replace(/\s+$/, "");
    if (!/^\s{2,}environment:/.test(trimmed)) continue;
    const rest = trimmed.replace(/^\s*environment:\s*/, "").trim();
    if (rest && !rest.startsWith("name:") && !rest.includes("${{")) {
      return [{ name: rest, branches: [], parsed: true }];
    }
    if (rest.startsWith("name:") || rest === "") {
      const envIndent = line.match(/^\s*/)?.[0].length ?? 0;
      const nextLines = [];
      for (let next = index + 1; next < lines.length; next += 1) {
        const nextLine = lines[next].replace(/\s+$/, "");
        if (nextLine === "") continue;
        const nextIndent = nextLine.match(/^\s*/)?.[0].length ?? 0;
        if (nextIndent > envIndent) nextLines.push(nextLine);
        else break;
      }
      const envBlock = rest === "" ? nextLines.join("\n") : `${line}
${nextLines.join("\n")}`;
      const expr = /\$\{\{(.+?)\}\}/s.exec(envBlock);
      if (expr) return parseEnvExpression(expr[1]);
      const staticName = /name:\s*['"]?([\w-]+)['"]?/.exec(envBlock);
      if (staticName) return [{ name: staticName[1], branches: [], parsed: true }];
    }
    if (rest.includes("${{")) {
      const expr = /\$\{\{(.+?)\}\}/.exec(rest);
      if (expr) return parseEnvExpression(expr[1]);
    }
    return [{ name: "", branches: [], parsed: false }];
  }
  return [];
}
function splitTopLevel(expr, separator) {
  const parts = [];
  let depth = 0;
  let quote = null;
  let current = "";
  for (let index = 0; index < expr.length; ) {
    const char = expr[index];
    if (quote) {
      if (char === quote) quote = null;
      current += char;
      index += 1;
    } else if (char === '"' || char === "'") {
      quote = char;
      current += char;
      index += 1;
    } else if (char === "(") {
      depth += 1;
      current += char;
      index += 1;
    } else if (char === ")") {
      depth -= 1;
      current += char;
      index += 1;
    } else if (depth === 0 && expr.startsWith(separator, index)) {
      parts.push(current);
      current = "";
      index += separator.length;
    } else {
      current += char;
      index += 1;
    }
  }
  if (current) parts.push(current);
  return parts;
}
var REF_NAME_SOURCE = `github\\.ref_name\\s*==\\s*['"]([^'"]+)['"]`;
var refNamesIn = (text) => [...text.matchAll(new RegExp(REF_NAME_SOURCE, "g"))].map((match) => match[1]);
function parseEnvExpression(expr) {
  const mappings = [];
  for (const segment of splitTopLevel(expr, "||").map((item) => item.trim())) {
    if (!segment || segment === "''" || segment === '""') continue;
    const group = /^\((.+)\)\s*&&\s*['"]([^'"]+)['"]/.exec(segment);
    if (group) {
      const branches = refNamesIn(group[1]);
      if (branches.length > 0) mappings.push({ name: group[2], branches, parsed: true });
      continue;
    }
    const branch = new RegExp(REF_NAME_SOURCE).exec(segment);
    const env = /&&\s*['"]([^'"]+)['"]/.exec(segment);
    if (branch && env) mappings.push({ name: env[1], branches: [branch[1]], parsed: true });
  }
  return mappings.length > 0 ? mappings : [{ name: "", branches: [], parsed: false }];
}
function byScopeThenName(a, b) {
  if (a.scope !== b.scope) return a.scope === "global" ? -1 : 1;
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}
function extractSecretsRefs(text) {
  const names = [];
  const seen = /* @__PURE__ */ new Set();
  for (const match of text.matchAll(/\$\{\{\s*secrets\.(\w+)\s*\}\}/g)) {
    const name = match[1];
    if (!seen.has(name)) {
      seen.add(name);
      names.push(name);
    }
  }
  const serviceRefs = /* @__PURE__ */ new Map();
  const caseBlocks = text.split(/\bcase\s+"\$\{\{\s*matrix\.service\s*\}\}"/);
  for (const block of caseBlocks.slice(1)) {
    const service = /(\w[\w-]*)\)\s*\w+=.*\$\{\{\s*secrets\.(\w+)\s*\}\}/.exec(block);
    if (!service) continue;
    const services = serviceRefs.get(service[2]) ?? /* @__PURE__ */ new Set();
    services.add(service[1]);
    serviceRefs.set(service[2], services);
  }
  return names.map((name) => {
    const services = serviceRefs.get(name);
    return services ? { name, scope: "service", services: [...services].sort() } : { name, scope: "global", services: null };
  }).sort(byScopeThenName);
}
function extractVariablesRefs(text) {
  const names = [];
  for (const match of text.matchAll(/\$\{\{\s*vars\.(\w+)\s*\}\}/g)) {
    if (!names.includes(match[1])) names.push(match[1]);
  }
  return names.sort().map((name) => ({ name }));
}
function stripComment(line) {
  let quote = null;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (quote) {
      if (char === quote) quote = null;
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === "#" && (index === 0 || line[index - 1] === " ")) {
      return line.slice(0, index);
    }
  }
  return line;
}
function toYamlLines(text) {
  const lines = [];
  for (const raw of text.split(/\r?\n/)) {
    const content = stripComment(raw.replace(/\s+$/, ""));
    if (!content.trim()) continue;
    lines.push({ indent: content.match(/^ */)[0].length, text: content.trim() });
  }
  return lines;
}
function splitFlow(text) {
  const parts = [];
  let depth = 0;
  let quote = null;
  let current = "";
  for (const char of text) {
    if (quote) {
      if (char === quote) quote = null;
      current += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      current += char;
    } else if (char === "[" || char === "{") {
      depth += 1;
      current += char;
    } else if (char === "]" || char === "}") {
      depth -= 1;
      current += char;
    } else if (char === "," && depth === 0) {
      parts.push(current.trim());
      current = "";
    } else {
      current += char;
    }
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}
function parseScalar(text) {
  const value = text.trim();
  if (value.length === 0) return null;
  if (value.startsWith("[") && value.endsWith("]")) return splitFlow(value.slice(1, -1)).map(parseScalar);
  const quoted = /^(["'])(.*)\1$/.exec(value);
  if (quoted) return quoted[1] === '"' ? quoted[2].replace(/\\"/g, '"') : quoted[2];
  if (value === "true" || value === "True" || value === "TRUE") return true;
  if (value === "false" || value === "False" || value === "FALSE") return false;
  if (/^-?\d+$/.test(value)) return Number(value);
  if (value === "null" || value === "~") return null;
  return value;
}
function splitEntry(text) {
  let quote = null;
  let depth = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quote) {
      if (char === quote) quote = null;
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === "[" || char === "{" || char === "(") {
      depth += 1;
    } else if (char === "]" || char === "}" || char === ")") {
      depth -= 1;
    } else if (char === ":" && depth === 0 && (index === text.length - 1 || text[index + 1] === " ")) {
      return { key: String(parseScalar(text.slice(0, index))), rest: text.slice(index + 1).trim() };
    }
  }
  return null;
}
function parseBlock(lines, pos, indent) {
  const first = lines[pos.index];
  if (!first || first.indent < indent) return null;
  if (first.text === "-" || first.text.startsWith("- ")) return parseSequence(lines, pos, first.indent);
  return parseMapping(lines, pos, first.indent);
}
function parseSequence(lines, pos, indent) {
  const items = [];
  while (pos.index < lines.length) {
    const line = lines[pos.index];
    if (line.indent !== indent || !(line.text === "-" || line.text.startsWith("- "))) break;
    if (line.text === "-") {
      pos.index += 1;
      items.push(parseBlock(lines, pos, indent + 1));
      continue;
    }
    const rest = line.text.slice(2).trim();
    if (splitEntry(rest)) {
      lines[pos.index] = { indent: indent + 2, text: rest };
      items.push(parseMapping(lines, pos, indent + 2));
    } else {
      pos.index += 1;
      items.push(parseScalar(rest));
    }
  }
  return items;
}
function parseMapping(lines, pos, indent) {
  const result = {};
  while (pos.index < lines.length) {
    const line = lines[pos.index];
    if (line.indent < indent) break;
    if (line.indent > indent) {
      pos.index += 1;
      continue;
    }
    const entry = splitEntry(line.text);
    if (!entry) break;
    pos.index += 1;
    if (entry.rest === "") {
      result[entry.key] = parseBlock(lines, pos, indent + 1);
    } else if (/^[|>][+-]?$/.test(entry.rest)) {
      const collected = [];
      while (pos.index < lines.length && lines[pos.index].indent > indent) {
        collected.push(lines[pos.index].text);
        pos.index += 1;
      }
      result[entry.key] = collected.join("\n");
    } else {
      result[entry.key] = parseScalar(entry.rest);
    }
  }
  return result;
}
function stringArray(value) {
  return Array.isArray(value) ? value.map((item) => String(item)) : [];
}
function parseWorkflowDispatchInputs(yamlText) {
  const lines = toYamlLines(yamlText);
  const start = lines.findIndex((line) => line.indent === 0 && /^(['"]?)on\1\s*:/.test(line.text));
  if (start < 0) return { dispatchable: false, inputs: [] };
  let end = start + 1;
  while (end < lines.length && lines[end].indent > 0) end += 1;
  const pos = { index: 0 };
  const parsed = parseMapping(lines.slice(start, end), pos, 0);
  const on = parsed.on ?? parsed["true"];
  let dispatchable = false;
  let inputsRaw = {};
  if (typeof on === "string") {
    dispatchable = on === "workflow_dispatch";
  } else if (Array.isArray(on)) {
    dispatchable = on.map(String).includes("workflow_dispatch");
  } else if (on && typeof on === "object") {
    const record = on;
    dispatchable = "workflow_dispatch" in record;
    const dispatch = record.workflow_dispatch;
    inputsRaw = dispatch && typeof dispatch === "object" ? dispatch.inputs ?? {} : {};
  }
  const inputs = [];
  if (inputsRaw && typeof inputsRaw === "object" && !Array.isArray(inputsRaw)) {
    for (const [name, spec] of Object.entries(inputsRaw)) {
      const record = spec && typeof spec === "object" && !Array.isArray(spec) ? spec : {};
      const fallback = record.default;
      const fallbackText = typeof fallback === "boolean" ? fallback ? "true" : "false" : fallback === void 0 || fallback === null ? "" : String(fallback);
      inputs.push({
        name,
        description: typeof record.description === "string" ? record.description : "",
        required: record.required === true,
        default: fallbackText,
        type: typeof record.type === "string" ? record.type : "string",
        options: stringArray(record.options)
      });
    }
  }
  return { dispatchable, inputs };
}

// plugins/rune-projects/src/node/core/deploy.ts
var DEFAULT_WORKFLOW_FILE = ".github/workflows/build-docker.yml";
var LOGS_TIMEOUT_MS = 6e4;
var LOGS_MAX_CHARS = 3e5;
var COMPARE_COMMIT_LIMIT = 50;
var NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
var BRANCH_PATTERN = /^[\w./-]+$/;
function parseGithubRepo(repoUrl) {
  const text = repoUrl.trim().replace(/^(?:https?|ssh|git):\/\//i, "");
  if (!text) return null;
  const url = /^(?:[\w.-]+@)?([\w.-]+)(?::\d+)?[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?(?:[?#].*)?$/.exec(text);
  if (url) return { host: url[1], owner: url[2], name: url[3] };
  const bare = /^([\w.-]+)\/([\w.-]+)$/.exec(text);
  return bare ? { host: "github.com", owner: bare[1], name: bare[2] } : null;
}
async function resolveDeployTarget(projectIdOrName, groupOrId) {
  const project = await resolveProject(projectIdOrName);
  const group = await resolveServiceGroup(project.id, groupOrId);
  const parsed = parseGithubRepo(group.repoUrl);
  if (!parsed) {
    throw new Error(
      `\u670D\u52A1\u7EC4\u300C${group.name}\u300D\u5C1A\u672A\u7ED1\u5B9A GitHub \u4ED3\u5E93\uFF1A\u8BF7\u7528 update_service_group \u8BBE\u7F6E repoUrl\uFF08owner/repo \u6216 GitHub \u5730\u5740\uFF09`
    );
  }
  if (parsed.host.toLowerCase() !== "github.com") {
    throw new Error(`\u53EA\u652F\u6301 GitHub.com \u4ED3\u5E93\uFF0C\u670D\u52A1\u7EC4\u300C${group.name}\u300D\u7684\u4ED3\u5E93\u5730\u5740\u6307\u5411 ${parsed.host}`);
  }
  return { project, group, owner: parsed.owner, name: parsed.name };
}
function workflowFileOf(group) {
  return group.deploy?.workflowFile?.trim() || DEFAULT_WORKFLOW_FILE;
}
function mergeChainOf(group) {
  return (group.deploy?.mergeChain ?? []).map((branch) => branch.trim()).filter((branch) => branch.length > 0);
}
var enc = encodeURIComponent;
var repoPath = (target) => `repos/${enc(target.owner)}/${enc(target.name)}`;
var fullName = (target) => `${target.owner}/${target.name}`;
var fileUrl = (path) => path.split("/").map(enc).join("/");
var ref = (branch) => fileUrl(branch);
var firstLine = (text, limit = 120) => (text ?? "").split("\n")[0]?.trim().slice(0, limit) ?? "";
async function fetchRepo(target) {
  const repo = await ghApi(
    repoPath(target)
  );
  return {
    owner: target.owner,
    name: target.name,
    fullName: repo.full_name,
    url: repo.html_url,
    defaultBranch: repo.default_branch ?? "",
    private: repo.private
  };
}
async function listBranches(target) {
  const data = await ghApi(`${repoPath(target)}/branches`, { query: { per_page: 100 } });
  return (Array.isArray(data) ? data : data?.branches ?? []).map((branch) => ({
    name: branch.name,
    sha: branch.commit?.sha ?? "",
    protected: Boolean(branch.protected)
  }));
}
async function branchSha(target, branch) {
  const data = await ghApi(`${repoPath(target)}/branches/${ref(branch)}`);
  const sha = data?.commit?.sha;
  if (!sha) throw new GhError(`\u5206\u652F ${branch} \u4E0D\u5B58\u5728`, 404);
  return sha;
}
function commitView(commit) {
  return {
    sha: commit.sha,
    message: firstLine(commit.commit?.message),
    author: commit.commit?.author?.name ?? "",
    date: commit.commit?.author?.date ?? ""
  };
}
async function compareBranches(target, base, head) {
  if (base === head) throw new Error("\u4E0D\u80FD\u5BF9\u6BD4\u76F8\u540C\u5206\u652F");
  let data;
  try {
    data = await ghApi(`${repoPath(target)}/compare/${ref(base)}...${ref(head)}`);
  } catch (error) {
    if (error instanceof GhError && error.status === 404) throw new GhError(`\u5206\u652F\u4E0D\u5B58\u5728\uFF1A${base} \u6216 ${head}`, 404);
    throw error;
  }
  return {
    repo: fullName(target),
    base,
    head,
    status: data?.status ?? "unknown",
    aheadBy: data?.ahead_by ?? 0,
    behindBy: data?.behind_by ?? 0,
    commits: (data?.commits ?? []).slice(0, COMPARE_COMMIT_LIMIT).map(commitView)
  };
}
function planMerge(comparison) {
  if (comparison.aheadBy === 0 && comparison.behindBy === 0) return "already-up-to-date";
  if (comparison.aheadBy === 0) return "nothing-to-merge";
  return comparison.behindBy === 0 ? "fast-forward" : "merge";
}
async function mergeBranches(target, base, head, options) {
  const comparison = await compareBranches(target, base, head);
  const plan = planMerge(comparison);
  const summary = { repo: fullName(target), base, head, plan, compare: comparison };
  if (!options.execute) return { dryRun: true, ...summary };
  if (plan === "fast-forward") {
    await ghApi(`${repoPath(target)}/git/refs/heads/${ref(base)}`, {
      method: "PATCH",
      body: { sha: await branchSha(target, head), force: false }
    });
    return { dryRun: false, ...summary, result: `\u5DF2\u5FEB\u8FDB\uFF1A${base} \u6307\u5411\u4E86 ${head} \u7684\u6700\u65B0\u63D0\u4EA4` };
  }
  if (plan === "merge") {
    try {
      await ghApi(`${repoPath(target)}/merges`, {
        method: "POST",
        body: { base, head, commit_message: options.message?.trim() || `Merge ${head} into ${base}` }
      });
    } catch (error) {
      if (error instanceof GhError && error.status === 409) {
        throw new GhError(`${head} \u2192 ${base} \u5B58\u5728\u5408\u5E76\u51B2\u7A81\uFF0C\u65E0\u6CD5\u81EA\u52A8\u5408\u5E76\uFF1B\u8BF7\u5148\u5728\u672C\u5730\u89E3\u51B3\u51B2\u7A81\u540E\u518D\u8BD5`, 409);
      }
      throw error;
    }
    let headSynced = false;
    if (options.syncHead) {
      try {
        await ghApi(`${repoPath(target)}/git/refs/heads/${ref(head)}`, {
          method: "PATCH",
          body: { sha: await branchSha(target, base), force: false }
        });
        headSynced = true;
      } catch (error) {
        if (!(error instanceof GhError && error.status === 422)) throw error;
      }
    }
    return {
      dryRun: false,
      ...summary,
      result: `\u5DF2\u5408\u5E76\uFF1A${head} \u2192 ${base}\uFF08\u751F\u6210\u5408\u5E76\u63D0\u4EA4\uFF09`,
      headSynced
    };
  }
  return {
    dryRun: false,
    ...summary,
    result: plan === "already-up-to-date" ? "\u4E24\u4E2A\u5206\u652F\u5DF2\u540C\u6B65\uFF0C\u65E0\u9700\u5408\u5E76" : `${head} \u6CA1\u6709 ${base} \u4E4B\u5916\u7684\u63D0\u4EA4\uFF0C\u65E0\u9700\u5408\u5E76`
  };
}
function requireBranchName(branch) {
  const name = branch.trim();
  if (!BRANCH_PATTERN.test(name) || name.startsWith("-") || name.includes("..")) {
    throw new Error(`\u5206\u652F\u540D\u4E0D\u5408\u6CD5\uFF1A${branch}`);
  }
  return name;
}
async function createBranch(target, branch, from) {
  const name = requireBranchName(branch);
  const sha = await branchSha(target, from);
  try {
    await ghApi(`${repoPath(target)}/git/refs`, {
      method: "POST",
      body: { ref: `refs/heads/${name}`, sha }
    });
  } catch (error) {
    if (error instanceof GhError && error.status === 422) throw new GhError(`\u5206\u652F ${name} \u5DF2\u5B58\u5728`, 422);
    throw error;
  }
  return { name, sha, protected: false };
}
async function listWorkflows(target) {
  const data = await ghApi(`${repoPath(target)}/actions/workflows`);
  return (data?.workflows ?? []).map((workflow) => ({
    id: workflow.id,
    name: workflow.name,
    path: workflow.path,
    state: workflow.state
  }));
}
async function resolveWorkflow(target, reference) {
  const workflows = await listWorkflows(target);
  const wanted = reference.trim();
  const wantedPath = wanted.toLowerCase().startsWith(".github/") ? wanted : `.github/workflows/${wanted}`;
  const found = workflows.find((workflow) => String(workflow.id) === wanted) ?? workflows.find((workflow) => workflow.path.toLowerCase() === wantedPath.toLowerCase()) ?? workflows.find((workflow) => workflow.name.toLowerCase() === wanted.toLowerCase());
  if (!found) {
    const available = workflows.map((workflow) => `${workflow.name}(${workflow.id})`).join("\u3001");
    throw new Error(`\u672A\u627E\u5230 workflow\u300C${wanted}\u300D${available ? `\u3002\u53EF\u7528\uFF1A${available}` : "\uFF08\u4ED3\u5E93\u91CC\u8FD8\u6CA1\u6709 workflow\uFF09"}`);
  }
  return found;
}
async function readWorkflowFile(target, path, branch) {
  let data;
  try {
    data = await ghApi(`${repoPath(target)}/contents/${fileUrl(path)}`, { query: { ref: branch } });
  } catch (error) {
    if (error instanceof GhError && error.status === 404) return null;
    throw error;
  }
  if (typeof data?.content !== "string") return null;
  return Buffer.from(data.content, data.encoding === "base64" ? "base64" : "utf8").toString("utf8");
}
async function analyzeWorkflow(target, path, branch) {
  const text = await readWorkflowFile(target, path, branch);
  if (text === null) return { found: false, environments: [], secrets: [], variables: [] };
  return { found: true, ...parseWorkflowConfig(text) };
}
async function readDispatchInputs(target, workflow, branch) {
  const text = await readWorkflowFile(target, workflow.path, branch);
  if (text === null) throw new Error(`\u5206\u652F ${branch} \u4E0A\u6CA1\u6709 ${workflow.path}`);
  return parseWorkflowDispatchInputs(text);
}
function validateDispatchInputs(workflowName, branch, inputs, definition) {
  if (!definition) return;
  if (!definition.dispatchable) {
    throw new Error(`workflow\u300C${workflowName}\u300D\u5728\u5206\u652F ${branch} \u4E0A\u6CA1\u6709 workflow_dispatch \u89E6\u53D1\u5668\uFF0C\u65E0\u6CD5\u624B\u52A8\u89E6\u53D1`);
  }
  const known = new Set(definition.inputs.map((input) => input.name));
  const missing = definition.inputs.filter((input) => input.required && !inputs[input.name]).map((input) => input.name);
  if (missing.length > 0) throw new Error(`\u7F3A\u5C11\u5FC5\u586B\u8F93\u5165\uFF1A${missing.join("\u3001")}`);
  const unknown = Object.keys(inputs).filter((key) => !known.has(key));
  if (unknown.length > 0) throw new Error(`\u672A\u5B9A\u4E49\u7684\u8F93\u5165\uFF1A${unknown.join("\u3001")}`);
}
async function dispatchWorkflow(target, workflow, branch, inputs, definition) {
  validateDispatchInputs(workflow.name, branch, inputs, definition);
  await ghApi(`${repoPath(target)}/actions/workflows/${workflow.id}/dispatches`, {
    method: "POST",
    body: { ref: branch, inputs }
  });
}
function runView(run2) {
  return {
    id: run2.id,
    name: run2.name,
    displayTitle: run2.display_title ?? "",
    status: run2.status,
    conclusion: run2.conclusion ?? null,
    event: run2.event ?? "",
    branch: run2.head_branch ?? "",
    sha: (run2.head_sha ?? "").slice(0, 7),
    number: run2.run_number ?? 0,
    createdAt: run2.created_at ?? "",
    updatedAt: run2.updated_at ?? "",
    url: run2.html_url ?? ""
  };
}
async function listRuns(target, filter = {}) {
  const data = await ghApi(`${repoPath(target)}/actions/runs`, {
    query: {
      per_page: Math.min(Math.max(filter.limit ?? 10, 1), 100),
      branch: filter.branch,
      workflow_id: filter.workflowId,
      status: filter.status
    }
  });
  return (data?.workflow_runs ?? []).map(runView);
}
async function listRunJobs(target, runId) {
  const data = await ghApi(`${repoPath(target)}/actions/runs/${runId}/jobs`, { query: { per_page: 100 } });
  return (data?.jobs ?? []).map((job) => ({
    id: job.id,
    name: job.name,
    status: job.status,
    conclusion: job.conclusion ?? null,
    startedAt: job.started_at ?? null,
    completedAt: job.completed_at ?? null,
    steps: (job.steps ?? []).map((step, index) => ({
      number: step.number ?? index + 1,
      name: step.name ?? "",
      status: step.status ?? "",
      conclusion: step.conclusion ?? null
    }))
  }));
}
async function readJobLog(target, jobId) {
  const log2 = await ghApi(`${repoPath(target)}/actions/jobs/${jobId}/logs`, {
    raw: true,
    timeoutMs: LOGS_TIMEOUT_MS
  });
  return (log2 ?? "").replace(/^\uFEFF/, "");
}
async function readRunLogs(target, runId, jobId) {
  if (jobId) {
    return `=== job ${jobId} ===
${await readJobLog(target, jobId)}`;
  }
  const jobs = await listRunJobs(target, runId);
  const sections = await Promise.all(
    jobs.map(async (job) => {
      try {
        return `=== ${job.name} (${job.status}${job.conclusion ? `/${job.conclusion}` : ""}) ===
${await readJobLog(target, job.id)}`;
      } catch (error) {
        return `=== ${job.name} (${job.status}) ===
\uFF08\u65E5\u5FD7\u4E0D\u53EF\u7528\uFF1A${error instanceof Error ? error.message : String(error)}\uFF09`;
      }
    })
  );
  const text = sections.join("\n\n");
  return text.length > LOGS_MAX_CHARS ? `\u2026\uFF08\u5DF2\u622A\u65AD\uFF0C\u4EC5\u4FDD\u7559\u6700\u540E ${LOGS_MAX_CHARS} \u5B57\u7B26\uFF09
${text.slice(-LOGS_MAX_CHARS)}` : text;
}
async function cancelRun(target, runId) {
  await ghApi(`${repoPath(target)}/actions/runs/${runId}/cancel`, { method: "POST" });
}
async function rerunRun(target, runId) {
  await ghApi(`${repoPath(target)}/actions/runs/${runId}/rerun`, { method: "POST" });
}
function requireSecretName(name) {
  const trimmed = name.trim();
  if (!NAME_PATTERN.test(trimmed)) {
    throw new Error(`\u540D\u79F0\u4E0D\u5408\u6CD5\uFF1A${name}\uFF08\u53EA\u5141\u8BB8\u5B57\u6BCD\u3001\u6570\u5B57\u3001\u4E0B\u5212\u7EBF\uFF0C\u4E14\u4E0D\u80FD\u4EE5\u6570\u5B57\u5F00\u5934\uFF09`);
  }
  if (/^github_/i.test(trimmed) || trimmed.toUpperCase() === "CI") {
    throw new Error(`\u540D\u79F0 ${trimmed} \u662F GitHub \u4FDD\u7559\u524D\u7F00\uFF0C\u4E0D\u80FD\u7528\u4F5C secret / variable \u540D`);
  }
  return trimmed;
}
function requireEnvironmentName(name) {
  const trimmed = name.trim();
  if (!trimmed) throw new Error("\u73AF\u5883\u540D\u4E0D\u80FD\u4E3A\u7A7A");
  return trimmed;
}
async function listEnvironments(target) {
  try {
    const data = await ghApi(`${repoPath(target)}/environments`);
    return (data?.environments ?? []).map((environment) => environment.name);
  } catch (error) {
    if (error instanceof GhError && error.status === 404) return [];
    throw error;
  }
}
async function createEnvironment(target, environment) {
  await ghApi(`${repoPath(target)}/environments/${enc(requireEnvironmentName(environment))}`, {
    method: "PUT",
    body: {}
  });
}
async function deleteEnvironment(target, environment) {
  await ghApi(`${repoPath(target)}/environments/${enc(requireEnvironmentName(environment))}`, { method: "DELETE" });
}
var envPath = (target, environment) => `${repoPath(target)}/environments/${enc(environment)}`;
async function inEnvironment(environment, run2) {
  try {
    return await run2();
  } catch (error) {
    if (error instanceof GhError && error.status === 404) {
      throw new GhError(`Environment\u300C${environment}\u300D\u4E0D\u5B58\u5728\uFF0C\u6216\u5F53\u524D\u8D26\u53F7\u65E0\u6743\u8BBF\u95EE\uFF08404\uFF09`, 404);
    }
    throw error;
  }
}
async function listSecrets(target, environment) {
  const data = await inEnvironment(
    environment,
    () => ghApi(`${envPath(target, environment)}/secrets`)
  );
  return (data?.secrets ?? []).map((secret) => ({ name: secret.name, updatedAt: secret.updated_at ?? null }));
}
async function setSecret(target, environment, name, value) {
  await inEnvironment(
    environment,
    () => runGh({
      args: ["secret", "set", requireSecretName(name), "--env", environment, "--repo", fullName(target)],
      stdin: value
    })
  );
}
async function deleteSecret(target, environment, name) {
  await ghApi(`${envPath(target, environment)}/secrets/${enc(requireSecretName(name))}`, { method: "DELETE" });
}
async function listVariables(target, environment) {
  const data = await inEnvironment(
    environment,
    () => ghApi(
      `${envPath(target, environment)}/variables`
    )
  );
  return (data?.variables ?? []).map((variable) => ({
    name: variable.name,
    value: variable.value,
    updatedAt: variable.updated_at ?? null
  }));
}
async function setVariable(target, environment, name, value) {
  const key = requireSecretName(name);
  try {
    await inEnvironment(
      environment,
      () => ghApi(`${envPath(target, environment)}/variables`, { method: "POST", body: { name: key, value } })
    );
    return "created";
  } catch (error) {
    if (!(error instanceof GhError && error.status === 409)) throw error;
    await ghApi(`${envPath(target, environment)}/variables/${enc(key)}`, { method: "PATCH", body: { value } });
    return "updated";
  }
}
async function deleteVariable(target, environment, name) {
  await ghApi(`${envPath(target, environment)}/variables/${enc(requireSecretName(name))}`, { method: "DELETE" });
}
async function checkConfig(target, environment, branch) {
  const explicit = branch?.trim();
  const mapped = target.group.environments.find((item) => item.name === environment)?.branch.trim();
  const analysisBranch = target.group.deploy?.analysisBranch?.trim() || "";
  const chainHead = mergeChainOf(target.group)[0] ?? "";
  const branchName = explicit || mapped || analysisBranch || chainHead || (await fetchRepo(target)).defaultBranch;
  if (!branchName) throw new Error("\u4ED3\u5E93\u6CA1\u6709\u9ED8\u8BA4\u5206\u652F\uFF0C\u65E0\u6CD5\u89E3\u6790 workflow\uFF1B\u8BF7\u4F20\u5165 branch");
  const [analysis, secrets, variables] = await Promise.all([
    analyzeWorkflow(target, workflowFileOf(target.group), branchName),
    listSecrets(target, environment),
    listVariables(target, environment)
  ]);
  const secretNames = new Set(secrets.map((secret) => secret.name));
  const variableNames = new Set(variables.map((variable) => variable.name));
  const branchSource = explicit ? "explicit" : mapped ? "environments" : analysisBranch ? "analysisBranch" : chainHead ? "mergeChain" : "default";
  return {
    repo: fullName(target),
    environment,
    branch: branchName,
    branchSource,
    analysis,
    missingSecrets: analysis.secrets.map((secret) => secret.name).filter((name) => !secretNames.has(name)),
    missingVariables: analysis.variables.map((variable) => variable.name).filter((name) => !variableNames.has(name))
  };
}
async function deployOverview(target) {
  const [repo, branches, workflows, runs, githubEnvironments] = await Promise.all([
    fetchRepo(target),
    listBranches(target),
    listWorkflows(target),
    listRuns(target, { limit: 10 }),
    listEnvironments(target)
  ]);
  const environments = target.group.environments ?? [];
  return {
    group: { id: target.group.id, name: target.group.name },
    repo,
    workflowFile: workflowFileOf(target.group),
    mergeChain: mergeChainOf(target.group),
    environments,
    githubEnvironments,
    branches,
    workflows,
    runs
  };
}

// plugins/rune-projects/src/node/panelTools.ts
function str(args, key) {
  const value = args[key];
  if (typeof value !== "string" || value.trim().length === 0) throw new Error(`\u53C2\u6570 ${key} \u5FC5\u586B`);
  return value;
}
function optStr(args, key) {
  const value = args[key];
  return typeof value === "string" && value.length > 0 ? value : void 0;
}
function optBool(args, key) {
  return typeof args[key] === "boolean" ? args[key] : void 0;
}
function optInt(args, key) {
  const value = args[key];
  return typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : void 0;
}
async function overview() {
  const projects = await listProjects();
  const launcher = launchOwner();
  const items = await Promise.all(
    projects.map(async (project) => {
      const statuses = await getQuickStatuses(project.id);
      return {
        ...project,
        total: statuses.length,
        running: statuses.filter((status) => status.status === "running").length,
        failed: statuses.filter((status) => status.lastExitCode !== null && status.lastExitCode !== void 0).length
      };
    })
  );
  return { launcher, projects: items };
}
async function projectDetail(projectId) {
  const project = await resolveProject(projectId);
  const [services, statuses, groups] = await Promise.all([
    listMicroservices(project.id),
    getStatuses(project.id),
    listServiceGroups(project.id)
  ]);
  const statusById = new Map(statuses.map((status) => [status.id, status]));
  const cards = /* @__PURE__ */ new Map();
  for (const service of services) {
    cards.set(service.id, {
      ...service,
      runtime: statusById.get(service.id) ?? {
        id: service.id,
        name: service.name,
        status: "stopped",
        pid: null,
        healthStatus: "unknown"
      },
      dependsOnNames: service.dependsOn.map((id) => services.find((item) => item.id === id)?.name ?? id).filter((name) => name.length > 0)
    });
  }
  const grouped = /* @__PURE__ */ new Set();
  const groupCards = groups.map((group) => {
    for (const id of group.serviceIds) grouped.add(id);
    return {
      ...group,
      services: group.serviceIds.map((id) => cards.get(id)).filter((card) => Boolean(card))
    };
  });
  return {
    project,
    groups: groupCards,
    ungrouped: services.filter((service) => !grouped.has(service.id)).map((service) => cards.get(service.id)).filter((card) => card !== void 0),
    launcher: launchOwner()
  };
}
async function afterAction(projectId, extra = {}) {
  return { ok: true, ...extra, statuses: await getStatuses(projectId) };
}
async function ungroupedServiceIds(projectId) {
  const [groups, services] = await Promise.all([
    listServiceGroups(projectId),
    listMicroservices(projectId)
  ]);
  const grouped = new Set(groups.flatMap((group) => group.serviceIds));
  return services.filter((service) => !grouped.has(service.id)).map((service) => service.id);
}
async function runAction(args) {
  const action = str(args, "action");
  const projectId = str(args, "projectId");
  const serviceId = optStr(args, "serviceId");
  const groupId = optStr(args, "groupId");
  const force = optBool(args, "force") ?? false;
  switch (action) {
    case "start-service":
      return afterAction(projectId, {
        started: await startMicroservice(projectId, str({ serviceId }, "serviceId"), force)
      });
    case "stop-service":
      await stopMicroservice(str({ serviceId }, "serviceId"));
      return afterAction(projectId);
    case "restart-service":
      return afterAction(projectId, {
        started: await restartMicroservice(
          projectId,
          str({ serviceId }, "serviceId")
        )
      });
    case "start-group":
      return afterAction(
        projectId,
        await startServiceGroup(projectId, str({ groupId }, "groupId"), force)
      );
    case "stop-group":
      await stopServiceGroup(projectId, str({ groupId }, "groupId"));
      return afterAction(projectId);
    case "restart-group":
      return afterAction(
        projectId,
        await restartServiceGroup(projectId, str({ groupId }, "groupId"))
      );
    case "start-all":
      return afterAction(projectId, await startAllServices(projectId, force));
    case "stop-all":
      await stopAllServices(projectId);
      return afterAction(projectId);
    case "start-ungrouped":
      return afterAction(
        projectId,
        await startServiceSet(projectId, await ungroupedServiceIds(projectId), force)
      );
    case "stop-ungrouped":
      await stopServiceSet(await ungroupedServiceIds(projectId));
      return afterAction(projectId);
    case "clear-logs":
      await clearLogs(str({ serviceId }, "serviceId"));
      return { ok: true };
    default:
      throw new Error(`\u672A\u77E5\u64CD\u4F5C: ${action}`);
  }
}
function serviceInput(args) {
  const source = args.service ?? {};
  const input = { name: str(source, "name") };
  const text = (key) => {
    const value = source[key];
    return typeof value === "string" ? value : void 0;
  };
  const optional = [
    "description",
    "repoUrl",
    "branch",
    "startCommand",
    "venvPath",
    "entryPoint",
    "host",
    "healthCheckPath",
    "notes"
  ];
  for (const key of optional) {
    const value = text(key);
    if (value !== void 0) Object.assign(input, { [key]: value });
  }
  const localPath = text("localPath");
  if (localPath !== void 0) input.localPath = localPath.trim();
  const port = source.port;
  if (typeof port === "number" && Number.isFinite(port)) input.port = Math.trunc(port);
  const serviceType = text("serviceType");
  if (serviceType) {
    input.serviceType = ["fastapi", "react", "custom", "desktop"].includes(serviceType) ? serviceType : "custom";
  }
  const shell = text("shell");
  if (shell === "cmd" || shell === "powershell") input.shell = shell;
  if (Array.isArray(source.dependsOn)) {
    input.dependsOn = source.dependsOn.filter((item) => typeof item === "string");
  }
  if (Array.isArray(source.techStack)) {
    input.techStack = source.techStack.filter((item) => typeof item === "string");
  }
  if (source.env && typeof source.env === "object" && !Array.isArray(source.env)) {
    const env = {};
    for (const [key, value] of Object.entries(source.env)) {
      if (typeof value === "string") env[key] = value;
    }
    input.env = env;
  }
  const sortOrder = source.sortOrder;
  if (typeof sortOrder === "number" && Number.isFinite(sortOrder)) input.sortOrder = Math.trunc(sortOrder);
  return input;
}
function groupInput(args) {
  const source = args.group ?? {};
  const input = { name: str(source, "name") };
  for (const key of ["englishName", "description", "localPath", "repoUrl"]) {
    const value = source[key];
    if (typeof value === "string") Object.assign(input, { [key]: value });
  }
  if (Array.isArray(source.serviceIds)) {
    input.serviceIds = source.serviceIds.filter((item) => typeof item === "string");
  }
  if (Array.isArray(source.environments)) {
    input.environments = source.environments.filter((item) => Boolean(item) && typeof item === "object").map((item) => {
      const name = typeof item.name === "string" ? item.name.trim() : "";
      const branch = typeof item.branch === "string" ? item.branch.trim() : "";
      if (!name || !branch) throw new Error("\u73AF\u5883\u7684\u540D\u79F0\u4E0E\u5206\u652F\u90FD\u5FC5\u987B\u586B\u5199");
      const domain = typeof item.domain === "string" ? item.domain.trim() : "";
      return domain ? { name, branch, domain } : { name, branch };
    });
  }
  if (source.deploy && typeof source.deploy === "object" && !Array.isArray(source.deploy)) {
    const config = source.deploy;
    const deployConfig = {};
    const workflowFile = typeof config.workflowFile === "string" ? config.workflowFile.trim() : "";
    if (workflowFile) deployConfig.workflowFile = workflowFile;
    const analysisBranch = typeof config.analysisBranch === "string" ? config.analysisBranch.trim() : "";
    if (analysisBranch) deployConfig.analysisBranch = analysisBranch;
    if (Array.isArray(config.mergeChain)) {
      deployConfig.mergeChain = config.mergeChain.filter((item) => typeof item === "string").map((item) => item.trim()).filter((item) => item.length > 0);
    }
    input.deploy = deployConfig;
  }
  const color = source.color;
  if (typeof color === "string" || color === null) input.color = color;
  const icon = source.icon;
  if (typeof icon === "string" || icon === null) input.icon = icon;
  return input;
}
async function deployAction(args) {
  const action = str(args, "action");
  const target = await resolveDeployTarget(str(args, "projectId"), str(args, "groupId"));
  const repo = `${target.owner}/${target.name}`;
  const text = (key) => {
    const value = optStr(args, key);
    if (!value) throw new Error(`\u53C2\u6570 ${key} \u5FC5\u586B`);
    return value;
  };
  const runId = () => {
    const value = optInt(args, "run");
    if (!value) throw new Error("\u53C2\u6570 run \u5FC5\u586B");
    return value;
  };
  const environment = () => requireEnvironmentName(text("environment"));
  switch (action) {
    case "overview":
      return deployOverview(target);
    case "runs":
      return {
        repo,
        runs: await listRuns(target, {
          branch: optStr(args, "branch"),
          workflowId: optInt(args, "workflowId"),
          status: optStr(args, "status"),
          limit: optInt(args, "limit") ?? 10
        })
      };
    case "run": {
      const id = runId();
      const [jobs, runs] = await Promise.all([listRunJobs(target, id), listRuns(target, { limit: 100 })]);
      return { repo, run: runs.find((run2) => run2.id === id) ?? null, jobs };
    }
    case "logs":
      return { text: await readRunLogs(target, runId(), optInt(args, "jobId") ?? null) };
    case "workflow-inputs": {
      const branch = text("branch");
      const workflow = await resolveWorkflow(target, text("workflow"));
      const [definition, analysis] = await Promise.all([
        readDispatchInputs(target, workflow, branch),
        analyzeWorkflow(target, workflow.path, branch)
      ]);
      return { repo, workflow, branch, ...definition, analysis };
    }
    case "dispatch": {
      const branch = text("branch");
      const workflow = await resolveWorkflow(target, text("workflow"));
      const source = args.inputs ?? {};
      const inputs = {};
      for (const [key, value] of Object.entries(source)) if (typeof value === "string") inputs[key] = value;
      const definition = await readDispatchInputs(target, workflow, branch);
      validateDispatchInputs(workflow.name, branch, inputs, definition);
      await dispatchWorkflow(target, workflow, branch, inputs, definition);
      return { ok: true };
    }
    case "cancel":
      await cancelRun(target, runId());
      return { ok: true };
    case "rerun":
      await rerunRun(target, runId());
      return { ok: true };
    case "compare":
      return compareBranches(target, text("base"), text("head"));
    case "merge":
      return mergeBranches(target, text("base"), text("head"), {
        execute: true,
        message: optStr(args, "message"),
        syncHead: optBool(args, "syncHead") ?? false
      });
    case "create-branch":
      return { branch: await createBranch(target, text("branch"), text("from")) };
    case "create-environment":
      await createEnvironment(target, environment());
      return { environments: await listEnvironments(target) };
    case "delete-environment":
      await deleteEnvironment(target, environment());
      return { environments: await listEnvironments(target) };
    case "secrets":
      return { repo, secrets: await listSecrets(target, environment()) };
    case "set-secret":
      await setSecret(target, environment(), text("name"), text("value"));
      return { repo, secrets: await listSecrets(target, environment()) };
    case "delete-secret":
      await deleteSecret(target, environment(), text("name"));
      return { repo, secrets: await listSecrets(target, environment()) };
    case "variables":
      return { repo, variables: await listVariables(target, environment()) };
    case "set-variable":
      await setVariable(target, environment(), text("name"), text("value"));
      return { repo, variables: await listVariables(target, environment()) };
    case "delete-variable":
      await deleteVariable(target, environment(), text("name"));
      return { repo, variables: await listVariables(target, environment()) };
    case "config-check":
      return checkConfig(target, environment(), optStr(args, "branch"));
    default:
      throw new Error(`\u672A\u77E5\u90E8\u7F72\u64CD\u4F5C: ${action}`);
  }
}
function candidateInput(candidate) {
  const input = { name: str(candidate, "name") };
  const text = (key) => {
    const value = candidate[key];
    return typeof value === "string" ? value : void 0;
  };
  const serviceType = text("serviceType");
  if (serviceType) {
    input.serviceType = ["fastapi", "react", "custom", "desktop"].includes(serviceType) ? serviceType : "custom";
  }
  const localPath = text("path");
  if (localPath) input.localPath = localPath;
  const startCommand = text("startCommand");
  if (startCommand) input.startCommand = startCommand;
  const venvPath = text("venvPath");
  if (venvPath) input.venvPath = venvPath;
  const entryPoint = text("entryPoint");
  if (entryPoint) input.entryPoint = entryPoint;
  if (typeof candidate.suggestedPort === "number" && candidate.suggestedPort > 0) {
    input.port = Math.trunc(candidate.suggestedPort);
  }
  if (Array.isArray(candidate.techStack)) {
    input.techStack = candidate.techStack.filter((item) => typeof item === "string");
  }
  return input;
}
function createPanelTools() {
  const object = (properties, required = []) => ({
    type: "object",
    properties,
    required
  });
  const id = { type: "string" };
  return {
    panel_overview: {
      description: "\u9879\u76EE\u603B\u89C8\uFF08\u8F7B\u91CF\u72B6\u6001\uFF09",
      inputSchema: object({}),
      run: async () => overview()
    },
    panel_project: {
      description: "\u9879\u76EE\u8BE6\u60C5\uFF1A\u670D\u52A1\u7EC4/\u670D\u52A1\u5361\u7247\u3001\u72B6\u6001",
      inputSchema: object({ projectId: id }, ["projectId"]),
      run: async (args) => projectDetail(str(args, "projectId"))
    },
    panel_action: {
      description: "\u542F\u505C/\u91CD\u542F/\u6E05\u65E5\u5FD7",
      inputSchema: object(
        { projectId: id, action: id, serviceId: id, groupId: id, force: { type: "boolean" } },
        ["projectId", "action"]
      ),
      run: async (args) => runAction(args)
    },
    panel_logs: {
      description: "\u8BFB\u53D6\u670D\u52A1\u65E5\u5FD7\u5C3E\u90E8",
      inputSchema: object({ serviceId: id, lines: { type: "integer" } }, ["serviceId"]),
      run: async (args) => {
        const serviceId = str(args, "serviceId");
        const lines = Math.min(optInt(args, "lines") ?? 300, 4e3);
        const text = await readRecentLogs(serviceId, Math.max(1, lines));
        return { text, empty: text.length === 0 };
      }
    },
    panel_save_service: {
      description: "\u65B0\u589E\u6216\u66F4\u65B0\u5FAE\u670D\u52A1\uFF08\u5E26 id \u4E3A\u66F4\u65B0\uFF09",
      inputSchema: object({ projectId: id, service: { type: "object" } }, ["projectId", "service"]),
      run: async (args) => {
        const projectId = str(args, "projectId");
        const input = serviceInput(args);
        const serviceId = optStr(args.service ?? {}, "id");
        const service = serviceId ? await updateMicroservice(projectId, serviceId, input) : await createMicroservice(projectId, input);
        return { service, detail: await projectDetail(projectId) };
      }
    },
    panel_delete_service: {
      description: "\u5220\u9664\u5FAE\u670D\u52A1",
      inputSchema: object({ projectId: id, serviceId: id }, ["projectId", "serviceId"]),
      run: async (args) => {
        const projectId = str(args, "projectId");
        await deleteMicroservice(projectId, str(args, "serviceId"));
        return { detail: await projectDetail(projectId) };
      }
    },
    panel_detect: {
      description: "\u63A2\u6D4B\u76EE\u5F55\u7684\u9879\u76EE\u7C7B\u578B",
      inputSchema: object({ path: id }, ["path"]),
      run: async (args) => ({
        detected: await detectProjectAt(str(args, "path"))
      })
    },
    panel_scan: {
      description: "\u626B\u63CF\u76EE\u5F55\u627E\u51FA\u53EF\u767B\u8BB0\u7684\u670D\u52A1",
      inputSchema: object({ rootPath: id, maxDepth: { type: "integer" } }, ["rootPath"]),
      run: async (args) => {
        const projectId = str(args, "projectId");
        const candidates = await scanDirectoryForProjects(
          str(args, "rootPath"),
          optInt(args, "maxDepth")
        );
        const existing = new Set(
          (await listMicroservices(projectId)).map(
            (service) => service.localPath.replace(/[\\/]+$/, "").toLowerCase()
          )
        );
        return { candidates, existingPaths: [...existing] };
      }
    },
    panel_import_scan: {
      description: "\u628A\u626B\u63CF\u7ED3\u679C\u767B\u8BB0\u4E3A\u670D\u52A1",
      inputSchema: object({ projectId: id, candidates: { type: "array" } }, ["projectId", "candidates"]),
      run: async (args) => {
        const projectId = str(args, "projectId");
        const candidates = Array.isArray(args.candidates) ? args.candidates : [];
        const result = await importBatch(
          projectId,
          candidates.map(candidateInput),
          optBool(args, "skipDuplicates") ?? true
        );
        return { result, detail: await projectDetail(projectId) };
      }
    },
    panel_save_group: {
      description: "\u65B0\u589E\u6216\u66F4\u65B0\u670D\u52A1\u7EC4\uFF08\u5E26 id \u4E3A\u66F4\u65B0\uFF09",
      inputSchema: object({ projectId: id, group: { type: "object" } }, ["projectId", "group"]),
      run: async (args) => {
        const projectId = str(args, "projectId");
        const input = groupInput(args);
        const groupId = optStr(args.group ?? {}, "id");
        const group = groupId ? await updateServiceGroup(projectId, groupId, input) : await createServiceGroup(projectId, input);
        return { group, detail: await projectDetail(projectId) };
      }
    },
    panel_delete_group: {
      description: "\u5220\u9664\u670D\u52A1\u7EC4",
      inputSchema: object({ projectId: id, groupId: id }, ["projectId", "groupId"]),
      run: async (args) => {
        const projectId = str(args, "projectId");
        await deleteServiceGroup(projectId, str(args, "groupId"));
        return { detail: await projectDetail(projectId) };
      }
    },
    panel_deploy: {
      description: "\u90E8\u7F72\u8FD0\u7EF4\uFF1A\u8FD0\u884C\u8BB0\u5F55\u3001\u5206\u652F\u5408\u5E76\u3001Environment \u914D\u7F6E\uFF08\u7ECF\u672C\u673A GitHub CLI\uFF09",
      inputSchema: object(
        {
          projectId: id,
          groupId: id,
          action: id,
          base: id,
          head: id,
          message: id,
          syncHead: { type: "boolean" },
          branch: id,
          workflow: { type: ["string", "integer"] },
          workflowId: { type: "integer" },
          run: { type: "integer" },
          jobId: { type: "integer" },
          inputs: { type: "object" },
          environment: id,
          name: id,
          value: id
        },
        ["projectId", "groupId", "action"]
      ),
      run: async (args) => deployAction(args)
    },
    panel_create_project: {
      description: "\u65B0\u5EFA\u9879\u76EE",
      inputSchema: object({ project: { type: "object" } }, ["project"]),
      run: async (args) => {
        const source = args.project ?? {};
        const project = await createProject({
          name: str(source, "name"),
          code: optStr(source, "code"),
          description: optStr(source, "description"),
          category: source.category === "life" ? "life" : "work",
          color: optStr(source, "color"),
          phaseLabel: optStr(source, "phaseLabel"),
          rootPath: optStr(source, "rootPath")
        });
        return { project, overview: await overview() };
      }
    },
    panel_update_project: {
      description: "\u66F4\u65B0\u9879\u76EE\uFF08\u4EC5\u8986\u76D6\u4F20\u5165\u5B57\u6BB5\uFF1BrootPath/code/description \u7A7A\u4E32\u8868\u793A\u6E05\u9664\uFF09",
      inputSchema: object({ projectId: id, project: { type: "object" } }, ["projectId"]),
      run: async (args) => {
        const projectId = str(args, "projectId");
        const source = args.project ?? {};
        const trimField = (key) => {
          const value = source[key];
          return typeof value === "string" ? value.trim() : void 0;
        };
        const name = trimField("name");
        if (name !== void 0 && name.length === 0) throw new Error("\u9879\u76EE\u540D\u79F0\u4E0D\u80FD\u4E3A\u7A7A");
        const code = trimField("code");
        await updateProject(projectId, {
          name,
          code: code === void 0 ? void 0 : code || null,
          description: trimField("description"),
          category: typeof source.category === "string" && (source.category === "work" || source.category === "life") ? source.category : void 0,
          color: optStr(source, "color"),
          phaseLabel: trimField("phaseLabel"),
          rootPath: trimField("rootPath")
        });
        return { ok: true };
      }
    },
    panel_delete_project: {
      description: "\u5220\u9664\u9879\u76EE\uFF08\u8F6F\u5220\u9664\uFF0C\u670D\u52A1\u5B9A\u4E49\u4E0E\u6570\u636E\u6587\u4EF6\u4FDD\u7559\uFF0C\u8FD0\u884C\u4E2D\u7684\u670D\u52A1\u4E0D\u4F1A\u88AB\u505C\u6B62\uFF09",
      inputSchema: object({ projectId: id }, ["projectId"]),
      run: async (args) => {
        await deleteProject(str(args, "projectId"));
        return { ok: true };
      }
    }
  };
}

// plugins/rune-projects/src/node/daemon.ts
var DEFAULT_IDLE_MS = 15 * 6e4;
var MIN_IDLE_MS = 1e3;
var IDLE_ENV = "RUNE_PROJECTS_DAEMON_IDLE_MS";
var TOKEN_PLACEHOLDER = "__RUNE_PANEL_TOKEN__";
var PANEL_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src data:",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'"
].join("; ");
function log(message) {
  try {
    (0, import_node_fs9.mkdirSync)(runtimeDir(), { recursive: true });
    (0, import_node_fs9.appendFileSync)(daemonLogFile(), `[${(/* @__PURE__ */ new Date()).toISOString()}] ${message}
`);
  } catch {
  }
}
function idleTimeoutMs() {
  const parsed = Number(process.env[IDLE_ENV]);
  return Number.isFinite(parsed) && parsed >= MIN_IDLE_MS ? parsed : DEFAULT_IDLE_MS;
}
function claimSlot(record) {
  return withFileLock(daemonRecordFile(), async () => {
    const current = readDaemonRecord();
    if (current && current.pid !== process.pid && isPidAlive(current.pid)) return false;
    await atomicWriteTextFile(daemonRecordFile(), `${JSON.stringify(record, null, 2)}
`);
    return true;
  });
}
async function releaseSlot(record) {
  await withFileLock(daemonRecordFile(), async () => {
    const current = readDaemonRecord();
    if (!current || current.pid !== record.pid || current.token !== record.token) return;
    await (0, import_promises5.rm)(daemonRecordFile(), { force: true });
  });
}
async function callTool(request, response, tools) {
  const body = await readJsonBody(request);
  if (!body || typeof body.name !== "string") throw new Error("\u9762\u677F\u8C03\u7528\u7F3A\u5C11 name");
  if (!Object.hasOwn(tools, body.name)) {
    sendJson(response, 404, { error: `\u672A\u77E5\u9762\u677F\u5DE5\u5177: ${body.name}` });
    return;
  }
  const args = body.args && typeof body.args === "object" && !Array.isArray(body.args) ? body.args : {};
  try {
    const value = await tools[body.name].run(args);
    sendJson(response, 200, { content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value });
  } catch (cause) {
    sendJson(response, 200, {
      isError: true,
      content: [{ type: "text", text: cause instanceof Error ? cause.message : String(cause) }]
    });
  }
}
function panelRoute(panelHtml, tools) {
  return async (request, response, endpoint) => {
    const url = (request.url ?? "/").split("?")[0];
    if (request.method === "GET" && (url === "/" || url === "/index.html")) {
      response.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Security-Policy": PANEL_CSP
      });
      response.end(panelHtml.replace(TOKEN_PLACEHOLDER, () => endpoint.token));
      return true;
    }
    if (request.method !== "POST" || !url.startsWith("/api/")) return false;
    if (request.headers.authorization !== `Bearer ${endpoint.token}`) {
      sendJson(response, 401, { error: "unauthorized" });
      return true;
    }
    if (url === "/api/ping") {
      sendJson(response, 200, { ok: true });
      return true;
    }
    if (url === "/api/tool") {
      try {
        await callTool(request, response, tools);
      } catch (cause) {
        sendJson(response, 400, { error: cause instanceof Error ? cause.message : String(cause) });
      }
      return true;
    }
    sendJson(response, 404, { error: "not found" });
    return true;
  };
}
async function detach() {
  await mergeUserEnvironment();
  (0, import_node_fs9.mkdirSync)(runtimeDir(), { recursive: true });
  const child = (0, import_node_child_process5.spawn)(process.execPath, [__filename], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    cwd: runtimeDir()
  });
  child.unref();
  child.once("error", (error) => {
    process.stderr.write(`spawn daemon failed: ${String(error)}
`);
    process.exit(1);
  });
  process.stdout.write(`${child.pid ?? 0}
`, () => process.exit(0));
}
async function run() {
  (0, import_node_fs9.mkdirSync)(runtimeDir(), { recursive: true });
  let panelHtml;
  try {
    panelHtml = (0, import_node_fs9.readFileSync)((0, import_node_path9.join)(distDir(), "panel.html"), "utf8");
  } catch {
    log("fatal: dist/panel.html \u7F3A\u5931\uFF0C\u65E0\u6CD5\u63D0\u4F9B\u9762\u677F");
    process.exit(1);
  }
  let lastActivity = Date.now();
  const server = await startLaunchServer((config) => launchLocalSupervisor(config), {
    owner: "daemon",
    route: panelRoute(panelHtml, createPanelTools()),
    onRequest: () => {
      lastActivity = Date.now();
    }
  });
  const record = {
    pid: process.pid,
    port: server.endpoint.port,
    token: server.endpoint.token,
    startedAt: server.endpoint.startedAt
  };
  if (!await claimSlot(record)) {
    await server.close();
    return;
  }
  const idleMs = idleTimeoutMs();
  log(`started: pid ${process.pid}, panel http://127.0.0.1:${record.port}/, idle ${idleMs}ms`);
  let stopping = false;
  let timer;
  const shutdown = async (reason) => {
    if (stopping) return;
    stopping = true;
    clearInterval(timer);
    await releaseSlot(record);
    await server.close();
    log(`stopped (${reason})`);
    process.exit(0);
  };
  timer = setInterval(() => {
    if (!server.claimed()) void server.claim().catch(() => void 0);
    if (Date.now() - lastActivity >= idleMs) void shutdown("idle");
  }, Math.min(ENDPOINT_CLAIM_INTERVAL_MS, idleMs));
  for (const signal of ["SIGTERM", "SIGINT"]) {
    process.on(signal, () => void shutdown(signal));
  }
  process.on("uncaughtException", (error) => log(`uncaught: ${String(error)}`));
  process.on("unhandledRejection", (cause) => log(`unhandled rejection: ${String(cause)}`));
}
function main() {
  if (process.argv.includes("--detach")) {
    void detach();
    return;
  }
  run().catch((error) => {
    log(`fatal: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
    process.exit(1);
  });
}
main();
