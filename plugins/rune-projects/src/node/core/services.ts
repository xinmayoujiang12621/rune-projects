import { exec, execFile, execSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { createConnection } from "node:net";
import { basename, dirname, join } from "node:path";
import { daemonEnabled, ensureDaemon } from "./daemon.ts";
import { withFileLock } from "./fileLock.ts";
import { readLaunchEndpoint, requestRemoteLaunch, type LaunchEndpoint } from "./launchBridge.ts";
import { createLogger } from "./logger.ts";
import { distDir, projectDataDir } from "./paths.ts";
import { scanDirectory } from "./scanner.ts";
import {
  appendServiceLog,
  clearServiceLogs,
  readLogTail,
  readServiceExitState,
  removeServiceLogFiles,
  serviceLogPath,
  writeServiceExitState,
} from "./serviceLogs.ts";
import {
  evaluateRuntimeRecord,
  isPidAlive,
  loadServiceRuntimeStore,
  mutateServiceRuntimeRecords,
  serviceRuntimeFilePath,
  type ServiceRuntimeRecord,
} from "./runtimeStore.ts";
import { createUuid, nowIso, readProjectJson, writeProjectJson } from "./store.ts";
import type {
  BatchImportResult,
  DetectedProject,
  Microservice,
  MicroserviceInput,
  MicroserviceStatus,
  PortHolder,
  ScannedProject,
  ServiceGroup,
  ServiceGroupInput,
} from "./types.ts";

const logger = createLogger("services");

const MICROSERVICES_FILE = "microservices.json";
const SERVICE_GROUPS_FILE = "service_groups.json";
const TASKKILL_TIMEOUT_MS = 8000;
const HEALTH_TIMEOUT_MS = 5000;
const SUPERVISOR_LAUNCH_TIMEOUT_MS = 10_000;
const SUPERVISOR_SCRIPT_ENV = "RUNE_PROJECTS_SUPERVISOR_SCRIPT";

export interface ServiceStartFailure {
  name: string;
  error: string;
}

export interface ServiceStartResult {
  started: string[];
  failed: ServiceStartFailure[];
}

export interface BuiltCommand {
  file: string;
  args: string[];
  cwd?: string;
  env: Record<string, string>;
  /** Windows cmd：args 是 /c 的原始命令行，须原样传给子进程（不做引号转义）。 */
  verbatimArgs?: true;
}

export interface SupervisorConfig {
  command: BuiltCommand;
  serviceId: string;
  projectId: string;
  logFile: string;
  runtimeFile: string;
}

function describeError(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/* ---------------- JSON 存储 ---------------- */

export function loadMicroservices(projectId: string): Microservice[] {
  return readProjectJson<Microservice[]>(projectId, MICROSERVICES_FILE) ?? [];
}

function loadServiceGroups(projectId: string): ServiceGroup[] {
  return readProjectJson<ServiceGroup[]>(projectId, SERVICE_GROUPS_FILE) ?? [];
}

/* ---------------- 写路径跨进程锁 ----------------
 * microservices.json / service_groups.json 是插件的单一事实文件；tmp+rename 只防撕裂，
 * 「读→改→写」并发时仍会 last-writer-wins 丢更新。所有非只读访问走文件锁，
 * 锁覆盖读取、变更和写回全过程；锁粒度 = 单个 JSON 文件。 */

async function mutateMicroservicesFile<T>(
  projectId: string,
  mutate: (services: Microservice[]) => T,
): Promise<T> {
  return withFileLock(join(projectDataDir(projectId), MICROSERVICES_FILE), async () => {
    const services = loadMicroservices(projectId);
    const result = mutate(services);
    writeProjectJson(projectId, MICROSERVICES_FILE, services);
    return result;
  });
}

async function mutateServiceGroupsFile<T>(
  projectId: string,
  mutate: (groups: ServiceGroup[]) => T,
): Promise<T> {
  return withFileLock(join(projectDataDir(projectId), SERVICE_GROUPS_FILE), async () => {
    const groups = loadServiceGroups(projectId);
    const result = mutate(groups);
    writeProjectJson(projectId, SERVICE_GROUPS_FILE, groups);
    return result;
  });
}

/* ---------------- 进程存活 ---------------- */

async function taskkillTree(pid: number): Promise<void> {
  await new Promise<void>((resolve) => {
    execFile(
      "taskkill",
      ["/PID", String(pid), "/T", "/F"],
      { encoding: "utf8", timeout: TASKKILL_TIMEOUT_MS, windowsHide: true },
      () => resolve(),
    );
  });
}

/**
 * 结束一个服务进程树。Windows 走 taskkill /T：记录的 pid 是包装/监督进程，
 * 只杀它会把 vite/uvicorn 孙进程留给系统托管（孤儿服务根因）。POSIX 退化为 SIGTERM → SIGKILL。
 */
async function killServiceProcessTree(pid: number): Promise<void> {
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
  const deadline = Date.now() + 2_000;
  while (isPidAlive(pid) && Date.now() < deadline) {
    await sleep(100);
  }
  if (!isPidAlive(pid)) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // 已退出或无权限：记录保留，下一轮回收再试
  }
}

async function waitForExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (isPidAlive(pid) && Date.now() < deadline) {
    await sleep(200);
  }
  return !isPidAlive(pid);
}

/* ---------------- 服务定义归一化 ---------------- */

/** 可被 update 覆盖的持久化字段子集；status 是运行态字段，id/projectId/createdAt 不可变。 */
type MicroservicePatch = Partial<Omit<Microservice, "id" | "projectId" | "createdAt" | "updatedAt" | "status">>;

/**
 * 归一化只处理「显式提供」的字段，缺省字段保持 undefined（=不修改）——
 * 部分更新语义对齐旧端 update_microservice 的 if let Some(v)。
 */
export function normalizeMicroserviceInput(input: MicroserviceInput): MicroservicePatch {
  if (input.name.trim().length === 0) throw new Error("服务名称不能为空");
  const patch: MicroservicePatch = { name: input.name.trim() };
  if (input.port !== undefined) {
    const port = typeof input.port === "number" && Number.isFinite(input.port) ? Math.trunc(input.port) : 0;
    if (port < 0 || port > 65535) throw new Error("端口必须在 0-65535 之间");
    patch.port = port;
  }
  if (input.serviceType !== undefined) {
    patch.serviceType =
      input.serviceType === "fastapi" || input.serviceType === "react" || input.serviceType === "desktop"
        ? input.serviceType
        : "custom";
  }
  if (input.description !== undefined) patch.description = input.description;
  if (input.repoUrl !== undefined) patch.repoUrl = input.repoUrl;
  if (input.localPath !== undefined) patch.localPath = input.localPath;
  if (input.branch !== undefined) patch.branch = input.branch;
  if (input.startCommand !== undefined) patch.startCommand = input.startCommand;
  if (input.venvPath !== undefined) patch.venvPath = input.venvPath;
  if (input.entryPoint !== undefined) patch.entryPoint = input.entryPoint;
  if (input.shell !== undefined) patch.shell = input.shell === "powershell" ? "powershell" : "cmd";
  if (input.host !== undefined) patch.host = input.host;
  if (input.healthCheckPath !== undefined) patch.healthCheckPath = input.healthCheckPath;
  if (input.dependsOn !== undefined) patch.dependsOn = input.dependsOn;
  if (input.env !== undefined) patch.env = input.env;
  if (input.nginxConfig !== undefined) patch.nginxConfig = input.nginxConfig;
  if (input.dockerImage !== undefined) patch.dockerImage = input.dockerImage;
  if (input.dockerComposePath !== undefined) patch.dockerComposePath = input.dockerComposePath;
  if (input.containerName !== undefined) patch.containerName = input.containerName;
  if (input.environments !== undefined) patch.environments = input.environments;
  if (input.techStack !== undefined) patch.techStack = input.techStack;
  if (input.notes !== undefined) patch.notes = input.notes;
  if (input.configServiceCode !== undefined) patch.configServiceCode = input.configServiceCode;
  if (input.iamServiceCode !== undefined) patch.iamServiceCode = input.iamServiceCode;
  if (input.sortOrder !== undefined) patch.sortOrder = input.sortOrder;
  return patch;
}

/** create/import 路径需要完整记录：缺省字段在默认值之后由 patch 覆盖。 */
function buildNewMicroservice(projectId: string, input: MicroserviceInput): Microservice {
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
    ...normalizeMicroserviceInput(input),
  };
}

/* ---------------- 端口占用 ---------------- */

function findPortListeners(port: number): Promise<PortHolder[]> {
  return new Promise((resolve) => {
    if (process.platform !== "win32") {
      // POSIX：lsof 拿监听 pid，ps 补进程名（best-effort，失败按无监听处理）
      exec(`lsof -t -i :${port} -sTCP:LISTEN`, { timeout: 4000 }, (error, stdout) => {
        if (error && !stdout) {
          resolve([]);
          return;
        }
        const pids = new Set<number>();
        for (const line of stdout.split(/\r?\n/)) {
          const pid = Number(line.trim());
          if (Number.isInteger(pid) && pid > 0) pids.add(pid);
        }
        const listeners: PortHolder[] = [];
        let pending = pids.size;
        if (pending === 0) {
          resolve([]);
          return;
        }
        for (const pid of pids) {
          execFile("ps", ["-p", String(pid), "-o", "comm="], { timeout: 4000 }, (_err, psOut) => {
            const name = (psOut ?? "").trim().split("/").at(-1) || `pid:${pid}`;
            listeners.push({ pid, name });
            pending -= 1;
            if (pending === 0) resolve(listeners);
          });
        }
      });
      return;
    }
    exec(
      `netstat -ano -p tcp | findstr ":${port} " | findstr "LISTENING"`,
      { windowsHide: true, timeout: 4000 },
      (error, stdout) => {
        if (error && !stdout) {
          resolve([]);
          return;
        }
        const pids = new Set<number>();
        for (const line of stdout.split(/\r?\n/)) {
          const parts = line.trim().split(/\s+/);
          const pid = Number(parts.at(-1));
          if (Number.isInteger(pid) && pid > 0) pids.add(pid);
        }
        const listeners: PortHolder[] = [];
        let pending = pids.size;
        if (pending === 0) {
          resolve([]);
          return;
        }
        for (const pid of pids) {
          execFile(
            "tasklist",
            ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"],
            { windowsHide: true, timeout: 4000 },
            (_err, taskOut) => {
              const first = (taskOut ?? "").split(/\r?\n/)[0]?.trim();
              if (first && first.startsWith('"')) {
                listeners.push({ pid, name: first.split('"')[1] ?? `pid:${pid}` });
              } else {
                listeners.push({ pid, name: `pid:${pid}` });
              }
              pending -= 1;
              if (pending === 0) resolve(listeners);
            },
          );
        }
      },
    );
  });
}

function waitPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    let attempts = 0;
    const probe = () => {
      const socket = createConnection({ port, host: "127.0.0.1" });
      const done = (occupied: boolean) => {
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
      socket.setTimeout(1000);
    };
    probe();
  });
}

/** 端口当前是否有进程在服务（单次 TCP connect 探测）。 */
function isPortServing(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ port, host: "127.0.0.1" });
    const done = (serving: boolean) => {
      socket.destroy();
      resolve(serving);
    };
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
    socket.once("timeout", () => done(false));
    socket.setTimeout(500);
  });
}

/* stopped 态的端口占用探测有外部成本（netstat/ps 子进程），状态轮询按端口短缓存（10s TTL）。 */
const PORT_HOLDER_PROBE_TTL_MS = 10_000;
const portHolderCache = new Map<number, { at: number; holder: PortHolder | null }>();

async function findStoppedPortHolder(port: number): Promise<PortHolder | null> {
  const cached = portHolderCache.get(port);
  if (cached && Date.now() - cached.at < PORT_HOLDER_PROBE_TTL_MS) return cached.holder;
  let holder: PortHolder | null = null;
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

/* ---------------- 命令构建 ---------------- */

/** 按空白切分参数：双引号内的空白保留，引号本身去掉。 */
function splitCommandArgs(text: string): string[] {
  const args: string[] = [];
  for (const match of text.matchAll(/"([^"]*)"|(\S+)/g)) args.push(match[1] ?? match[2]!);
  return args;
}

function resolvePmToNode(command: string): { file: string; args: string[] } | null {
  const trimmed = command.trim();
  const match = /^(npm|npx|yarn|pnpm)\b\s*(.*)$/.exec(trimmed);
  if (!match) return null;
  const pm = match[1]!;
  const rest = match[2] ?? "";
  // 复合命令（&&、管道、重定向）要交给 shell 解释，不能拆成参数喂给包管理器
  if (/[|&;<>]/.test(rest)) return null;
  const which = process.platform === "win32" ? "where" : "which";
  try {
    const nodePath = execSync(`${which} node`, {
      encoding: "utf-8",
      windowsHide: true,
      timeout: 4000,
    });
    const nodeFile = nodePath.split(/\r?\n/)[0]?.trim();
    if (!nodeFile) return null;
    const nodeDir = nodeFile.slice(0, nodeFile.lastIndexOf(process.platform === "win32" ? "\\" : "/"));
    const script =
      pm === "npm"
        ? joinPath(nodeDir, "node_modules", "npm", "bin", "npm-cli.js")
        : pm === "npx"
          ? joinPath(nodeDir, "node_modules", "npm", "bin", "npx-cli.js")
          : pm === "yarn"
            ? joinPath(nodeDir, "node_modules", "yarn", "bin", "yarn.js")
            : joinPath(nodeDir, "node_modules", "pnpm", "bin", "pnpm.cjs");
    if (!existsSync(script)) return null;
    return { file: nodeFile, args: [script, ...splitCommandArgs(rest)] };
  } catch {
    return null;
  }
}

function joinPath(...segments: string[]): string {
  let result = segments[0]!;
  for (const segment of segments.slice(1)) {
    result +=
      result.endsWith("\\") || result.endsWith("/")
        ? segment
        : (process.platform === "win32" ? "\\" : "/") + segment;
  }
  return result;
}

function buildFastapiCommand(service: Microservice): BuiltCommand {
  if (!service.venvPath) throw new Error(`FastAPI 服务「${service.name}」缺少 venv 路径`);
  const python =
    process.platform === "win32" ? `${service.venvPath}\\Scripts\\python.exe` : `${service.venvPath}/bin/python`;
  if (!existsSync(python)) throw new Error(`venv Python 不存在: ${python}`);
  const entry = service.entryPoint || "main:app";
  const host = service.host || "0.0.0.0";
  const args = [python, "-m", "uvicorn", entry, "--host", host];
  if (service.port > 0) args.push("--port", String(service.port));
  return {
    file: python,
    args: args.slice(1),
    cwd: service.localPath || undefined,
    env: { PYTHONUNBUFFERED: "1", PYTHONIOENCODING: "utf-8" },
  };
}

export function buildReactOrCustomCommand(service: Microservice): BuiltCommand {
  const raw = service.serviceType === "react" ? service.startCommand || "pnpm run dev" : service.startCommand;
  if (!raw || raw.trim().length === 0) {
    throw new Error(`服务「${service.name}」缺少启动命令`);
  }
  const env: Record<string, string> = {};
  if (service.serviceType === "react" && service.port > 0) {
    env.PORT = String(service.port);
    env.HOST = service.host || "0.0.0.0";
  }
  const isWin = process.platform === "win32";
  if (isWin && service.shell === "powershell") {
    return {
      file: "powershell.exe",
      args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", raw.trim()],
      cwd: service.localPath || undefined,
      env,
    };
  }
  const resolved = resolvePmToNode(raw);
  if (resolved) {
    return { file: resolved.file, args: resolved.args, cwd: service.localPath || undefined, env };
  }
  return {
    file: isWin ? "cmd.exe" : "/bin/sh",
    // Windows：整条命令外再包一层引号并原样传参（/s 让 cmd 去掉最外层引号）。否则命令里的双引号
    // 会被转义成 \"，带空格的路径、带引号的参数都启动不了
    args: isWin ? ["/d", "/s", "/c", `"${raw.trim()}"`] : ["-lc", raw.trim()],
    ...(isWin ? { verbatimArgs: true as const } : {}),
    cwd: service.localPath || undefined,
    env,
  };
}

export function buildCommand(service: Microservice): BuiltCommand {
  return service.serviceType === "fastapi" ? buildFastapiCommand(service) : buildReactOrCustomCommand(service);
}

/* ---------------- 拓扑排序（dependsOn） ---------------- */

function topoSort(services: Microservice[], targetId: string): Microservice[] {
  const byId = new Map(services.map((service) => [service.id, service]));
  const target = byId.get(targetId);
  if (!target) throw new Error(`服务不存在: ${targetId}`);
  const needed = new Set<string>();
  const visit = (id: string, stack: Set<string>) => {
    if (needed.has(id)) return;
    if (stack.has(id)) throw new Error("服务依赖存在循环");
    stack.add(id);
    const service = byId.get(id);
    if (!service) throw new Error(`依赖的服务不存在: ${id}`);
    for (const dep of service.dependsOn) visit(dep, stack);
    stack.delete(id);
    needed.add(id);
  };
  visit(targetId, new Set());
  const list = [...needed].map((id) => byId.get(id)!);
  // Kahn：先启动被依赖者
  const ordered: Microservice[] = [];
  const done = new Set<string>();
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

function topoSortWithin(services: Microservice[]): Microservice[] {
  const byId = new Map(services.map((service) => [service.id, service]));
  const inDegree = new Map<string, number>();
  for (const service of services) {
    inDegree.set(service.id, 0);
  }
  for (const service of services) {
    for (const dep of service.dependsOn) {
      if (byId.has(dep)) inDegree.set(service.id, (inDegree.get(service.id) ?? 0) + 1);
    }
  }
  const queue = services.filter((service) => (inDegree.get(service.id) ?? 0) === 0).map((service) => service.id);
  const ordered: Microservice[] = [];
  while (queue.length > 0) {
    const id = queue.shift()!;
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
  if (ordered.length !== services.length) throw new Error("服务依赖存在循环，无法排序启动");
  return ordered;
}

/* ---------------- 健康检查 ---------------- */

function probeHealth(service: Microservice): Promise<"healthy" | "unhealthy" | "unknown"> {
  if (!service.healthCheckPath || service.port <= 0) {
    return Promise.resolve("unknown");
  }
  const host = service.host === "0.0.0.0" ? "127.0.0.1" : service.host;
  return new Promise((resolve) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS);
    fetch(`http://${host}:${service.port}${service.healthCheckPath}`, { signal: controller.signal })
      .then((res) => {
        clearTimeout(timer);
        resolve(res.ok ? "healthy" : "unhealthy");
      })
      .catch(() => {
        clearTimeout(timer);
        resolve("unhealthy");
      });
  });
}

/* ---------------- 项目类型探测 ---------------- */

const VENV_DIR_NAMES = [".venv", "venv", "env"];
const PY_ENTRY_CANDIDATES = ["main.py", "app.py", "application.py", "server.py"];
const NODE_DEP_TECH: Array<[string, string]> = [
  ["react", "react"],
  ["vue", "vue"],
  ["next", "next"],
  ["nuxt", "nuxt"],
  ["vite", "vite"],
  ["express", "express"],
  ["@nestjs/core", "nestjs"],
];

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function readTextFile(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf-8");
  } catch {
    return null;
  }
}

function dirBaseName(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  const index = Math.max(trimmed.lastIndexOf("\\"), trimmed.lastIndexOf("/"));
  return index >= 0 ? trimmed.slice(index + 1) : trimmed;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 读取 pyproject.toml 的 [project]/[package] name。 */
function readTomlProjectName(text: string): string | undefined {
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
  return undefined;
}

/** 在目录下找 venv：Windows 验证 Scripts/python.exe，POSIX 验证 bin/python。 */
async function findVenv(dir: string): Promise<string | undefined> {
  const pythonRel = process.platform === "win32" ? ["Scripts", "python.exe"] : ["bin", "python"];
  for (const name of VENV_DIR_NAMES) {
    const candidate = joinPath(dir, name);
    if (await pathExists(joinPath(candidate, ...pythonRel))) return candidate;
  }
  return undefined;
}

interface PyEntryProbe {
  entryPoint?: string;
  framework?: string;
  uvicorn: boolean;
}

/** 探测 python 入口文件：含 FastAPI( / Flask( / uvicorn 引用时给出 module:app 入口点。 */
async function probePythonEntry(dir: string): Promise<PyEntryProbe> {
  let uvicorn = false;
  for (const file of PY_ENTRY_CANDIDATES) {
    const text = await readTextFile(joinPath(dir, file));
    if (text === null) continue;
    if (text.includes("uvicorn")) uvicorn = true;
    const framework = text.includes("FastAPI(") ? "fastapi" : text.includes("Flask(") ? "flask" : undefined;
    if (framework || text.includes("uvicorn")) {
      return { entryPoint: `${file.replace(/\.py$/, "")}:app`, framework, uvicorn };
    }
  }
  return { uvicorn };
}

async function detectFastapiAt(dir: string): Promise<DetectedProject> {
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
    suggestedName: (pyproject ? readTomlProjectName(pyproject) : undefined) ?? dirBaseName(dir),
    port: 8000,
    venvPath: await findVenv(dir),
    entryPoint: probe.entryPoint ?? "main:app",
    techStack: [...new Set(techStack)],
  };
}

async function detectReactAt(dir: string, pkgRaw: string): Promise<DetectedProject> {
  const pkg: unknown = JSON.parse(pkgRaw);
  if (!isRecord(pkg)) return { serviceType: "react", suggestedName: dirBaseName(dir) };
  const deps = {
    ...(isRecord(pkg.dependencies) ? pkg.dependencies : {}),
    ...(isRecord(pkg.devDependencies) ? pkg.devDependencies : {}),
  };
  const techStack = ["node"];
  for (const [dep, tech] of NODE_DEP_TECH) {
    if (dep in deps) techStack.push(tech);
  }
  const port = techStack.includes("next") ? 3000 : 5173;
  let startCommand: string | undefined;
  const scripts = isRecord(pkg.scripts) ? pkg.scripts : {};
  if (typeof scripts.dev === "string") {
    // 默认 pnpm；锁文件为 yarn/npm 时对应调整
    const runner = (await pathExists(joinPath(dir, "pnpm-lock.yaml")))
      ? "pnpm"
      : (await pathExists(joinPath(dir, "yarn.lock")))
        ? "yarn"
        : (await pathExists(joinPath(dir, "package-lock.json")))
          ? "npm"
          : "pnpm";
    startCommand = runner === "yarn" ? "yarn dev" : `${runner} run dev`;
  }
  const name = typeof pkg.name === "string" && pkg.name.trim().length > 0 ? pkg.name.trim() : dirBaseName(dir);
  return { serviceType: "react", suggestedName: name, port, startCommand, techStack };
}

async function detectProjectAtImpl(dir: string): Promise<DetectedProject> {
  const dirStat = await stat(dir).catch(() => null);
  if (!dirStat?.isDirectory()) return {};
  // Python 标记优先于 package.json
  if ((await pathExists(joinPath(dir, "requirements.txt"))) || (await pathExists(joinPath(dir, "pyproject.toml")))) {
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
  // 无标记文件时按 python 入口兜底识别 fastapi
  const probe = await probePythonEntry(dir);
  if (probe.entryPoint) return detectFastapiAt(dir);
  return { serviceType: "custom", suggestedName: dirBaseName(dir) };
}

/* ---------------- 监督进程拉起 ---------------- */

/** 监督进程脚本：与本入口同目录的 dist/supervisor.cjs（测试可用环境变量覆写）。 */
export function supervisorScriptPath(): string {
  const override = process.env[SUPERVISOR_SCRIPT_ENV]?.trim();
  if (override) return override;
  return join(distDir(), "supervisor.cjs");
}

/** 监督进程启动配置：命令、环境、日志文件与运行时进程表路径。 */
export function buildSupervisorConfig(service: Microservice, built: BuiltCommand): SupervisorConfig {
  const logFile = serviceLogPath(service.id);
  mkdirSync(dirname(logFile), { recursive: true });
  return {
    command: { ...built, env: { ...built.env, ...(service.env ?? {}) } },
    serviceId: service.id,
    projectId: service.projectId,
    logFile,
    runtimeFile: serviceRuntimeFilePath(),
  };
}

/**
 * 在本进程里拉起一个脱离进程树的服务监督进程，返回其 pid。
 * 经由一次「即退的中介进程」二次 spawn：监督进程的父进程随即退出，不再挂在调用方的进程树上。
 * 注意：调用方若处于 KILL_ON_JOB_CLOSE 的 Job 内（会话级 MCP 进程），监督进程仍在该 Job 里，
 * 会随会话一起被回收——需要持久运行时请经 launchServiceSupervisor 委托扩展宿主。
 */
export async function launchLocalSupervisor(config: SupervisorConfig): Promise<number> {
  const supervisorScript = supervisorScriptPath();
  if (!existsSync(supervisorScript)) {
    throw new Error(`监督进程脚本缺失: ${supervisorScript}（请重新构建并更新插件）`);
  }
  mkdirSync(dirname(config.logFile), { recursive: true });
  const configFile = join(
    dirname(config.logFile),
    `.${basename(config.logFile)}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.launch.json`,
  );
  const env: NodeJS.ProcessEnv = { ...process.env };
  // 扩展宿主内 process.execPath 是 Electron 可执行文件，必须以 Node 模式运行
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = "1";
  sweepStaleLaunchConfigs(dirname(config.logFile));
  writeFileSync(configFile, JSON.stringify(config), "utf-8");
  try {
    return await new Promise<number>((resolve, reject) => {
      const starter = spawn(process.execPath, [supervisorScript, "--detach", configFile], {
        env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => {
        starter.kill();
        reject(new Error("启动服务监督进程超时"));
      }, SUPERVISOR_LAUNCH_TIMEOUT_MS);
      starter.stdout?.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf-8");
      });
      starter.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf-8");
      });
      starter.once("error", (error) => {
        clearTimeout(timer);
        reject(new Error(`启动服务监督进程失败: ${String(error)}`));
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
            `服务监督进程启动失败 (code ${code}): ${stderr.trim() || stdout.trim() || "无输出"}`,
          ),
        );
      });
    });
  } catch (cause) {
    // 只有中介进程启动失败才由调用方清理；成功时配置文件要留给脱离的监督进程读取后自行删除
    // （监督进程要等 Node 启动完才读文件，这里抢先删掉会让它静默退出、服务根本起不来）。
    rmSync(configFile, { force: true });
    throw cause;
  }
}

const LAUNCH_CONFIG_PREFIX = ".";
const LAUNCH_CONFIG_SUFFIX = ".launch.json";
const LAUNCH_CONFIG_MAX_AGE_MS = 60 * 60 * 1000;

/** 清掉监督进程异常退出后遗留的启动配置（监督进程正常会在读取后自删）。 */
function sweepStaleLaunchConfigs(dir: string): void {
  const deadline = Date.now() - LAUNCH_CONFIG_MAX_AGE_MS;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.startsWith(LAUNCH_CONFIG_PREFIX) || !name.endsWith(LAUNCH_CONFIG_SUFFIX)) continue;
    const path = join(dir, name);
    try {
      if (statSync(path).mtimeMs < deadline) unlinkSync(path);
    } catch {
      // 已被清理或暂时占用：下次再扫
    }
  }
}

/**
 * 拉起服务监督进程并返回其 pid。拉起端点在世时优先委托过去（属主为扩展宿主或守护进程，服务可跨会话持久运行）；
 * 守护进程模式（Cursor 等没有扩展宿主的宿主）下端点不在时先拉起守护进程再委托；
 * 没有端点可用或委托失败时退回本进程拉起（随会话回收）。
 */
export async function launchServiceSupervisor(service: Microservice, built: BuiltCommand): Promise<number> {
  const config = buildSupervisorConfig(service, built);
  const endpoint = await availableLaunchEndpoint();
  if (endpoint) {
    try {
      return await requestRemoteLaunch(config, endpoint);
    } catch (cause) {
      logger.warn(
        `经${endpoint.owner === "daemon" ? "守护进程" : "扩展宿主"}拉起失败，退回本进程拉起:`,
        describeError(cause),
      );
    }
  }
  return launchLocalSupervisor(config);
}

async function availableLaunchEndpoint(): Promise<LaunchEndpoint | null> {
  const live = (): LaunchEndpoint | null => {
    const endpoint = readLaunchEndpoint();
    return endpoint && endpoint.pid !== process.pid && isPidAlive(endpoint.pid) ? endpoint : null;
  };
  const current = live();
  if (current || !daemonEnabled()) return current;
  try {
    await ensureDaemon();
  } catch (cause) {
    logger.warn("守护进程拉起失败，退回本进程拉起:", describeError(cause));
    return null;
  }
  return live();
}

/* ---------------- 启停与状态 ---------------- */

/** 磁盘事实推导：start 链路用它静默跳过已运行服务；竞态兜底在 startOne 锁内守卫。 */
function isServiceActive(serviceId: string): boolean {
  return evaluateRuntimeRecord(loadServiceRuntimeStore()[serviceId]) !== "stopped";
}

export function serviceOwner(record: ServiceRuntimeRecord | undefined): "plugin" | "external" | undefined {
  if (!record || evaluateRuntimeRecord(record) === "stopped") return undefined;
  return record.ownerPid === record.pid ? "plugin" : "external";
}

async function startOne(service: Microservice, force: boolean): Promise<void> {
  // 双开守卫：占位记录（pid=0）先于端口预检写入，把「守卫通过 → 拉起监督进程 → 写 pid」
  // 之间的窗口关掉；并发启动会在锁内撞上 running/starting 而失败。
  await mutateServiceRuntimeRecords((records) => {
    const derived = evaluateRuntimeRecord(records[service.id]);
    if (derived === "running") {
      throw new Error(
        `ALREADY_RUNNING::${JSON.stringify({ serviceId: service.id, pid: records[service.id]?.pid ?? 0 })}（服务已在运行，可能由其他会话或进程启动）`,
      );
    }
    if (derived === "starting") {
      throw new Error(
        `ALREADY_RUNNING::${JSON.stringify({ serviceId: service.id, pid: 0 })}（服务正在启动中）`,
      );
    }
    records[service.id] = {
      pid: 0,
      ownerPid: process.pid,
      startedAt: nowIso(),
      serviceId: service.id,
      projectId: service.projectId,
    };
  });
  try {
    // 端口占用预检
    if (service.port > 0) {
      const listeners = await findPortListeners(service.port);
      if (listeners.length > 0) {
        if (!force) {
          throw new Error(
            `PORT_BUSY::${JSON.stringify({ port: service.port, processes: listeners })}（端口 ${service.port} 被占用，已取消启动；可强制启动）`,
          );
        }
        for (const listener of listeners) {
          await killServiceProcessTree(listener.pid);
        }
        const freed = await waitPortFree(service.port);
        if (!freed) throw new Error(`端口 ${service.port} 无法释放，启动失败`);
      }
    }
    const built = buildCommand(service);
    const pid = await launchServiceSupervisor(service, built);
    // 真实 pid 落盘：磁盘事实由「启动中占位」升级为「运行中」。
    // 属主即监督进程自身（ownerPid === pid），只要服务在跑，孤儿记录清理就不会误杀它。
    await mutateServiceRuntimeRecords((records) => {
      records[service.id] = {
        pid,
        ownerPid: pid,
        startedAt: nowIso(),
        serviceId: service.id,
        projectId: service.projectId,
      };
    });
    logger.debug("service started:", service.name, `pid=${pid}`);
  } catch (cause) {
    // 启动失败（含 PORT_BUSY）：只清本进程写下的启动中占位，不碰其他启动方的真实记录。
    await mutateServiceRuntimeRecords((records) => {
      const record = records[service.id];
      if (record && record.pid === 0 && record.ownerPid === process.pid) {
        delete records[service.id];
      }
    }).catch(() => undefined);
    throw cause;
  }
}

/** 启动单个服务（含依赖连带启动），返回本次实际启动的服务名列表。 */
export async function startMicroservice(
  projectId: string,
  serviceId: string,
  force = false,
): Promise<string[]> {
  const services = loadMicroservices(projectId);
  const chain = topoSort(services, serviceId);
  const started: string[] = [];
  for (const service of chain) {
    if (isServiceActive(service.id)) continue;
    await startOne(service, force);
    started.push(service.name);
  }
  return started;
}

/** 按磁盘记录停止服务——即使不是本进程拉起的（taskkill /T /F 只依赖 pid）。 */
export async function stopMicroservice(serviceId: string): Promise<void> {
  const record = loadServiceRuntimeStore()[serviceId];
  const derived = evaluateRuntimeRecord(record);
  if (derived === "stopped") {
    // 记录失效或不存在：清掉陈旧记录
    if (record) {
      await mutateServiceRuntimeRecords((records) => {
        if (evaluateRuntimeRecord(records[serviceId]) === "stopped") {
          delete records[serviceId];
        }
      }).catch(() => undefined);
    }
    return;
  }
  const targetPid = record!.pid;
  const pluginOwned = record!.ownerPid === targetPid;
  if (pluginOwned) appendServiceLog(serviceId, "===== 服务停止 =====");
  await killServiceProcessTree(targetPid);
  // 轮询确认死亡：不依赖属主进程的 exit 事件
  await waitForExit(targetPid, TASKKILL_TIMEOUT_MS);
  await mutateServiceRuntimeRecords((records) => {
    const current = records[serviceId];
    // 进程没死透时保留记录，让状态推导继续如实反映 running
    if (current && current.pid === targetPid && !isPidAlive(targetPid)) {
      delete records[serviceId];
    }
  }).catch(() => undefined);
  if (pluginOwned) writeServiceExitState(serviceLogPath(serviceId), { lastExitCode: null, exitedAt: nowIso() });
}

export async function restartMicroservice(projectId: string, serviceId: string): Promise<string[]> {
  const service = loadMicroservices(projectId).find((item) => item.id === serviceId);
  await stopMicroservice(serviceId);
  // 按端口释放判定；无端口服务保留固定宽限
  if (service && service.port > 0) {
    const freed = await waitPortFree(service.port);
    if (!freed) {
      // 指名道姓：重启失败最常见的原因是端口被「外部进程」占着（不属于本服务，stop 杀不掉）。
      let hint = "";
      try {
        const listeners = await findPortListeners(service.port);
        if (listeners.length > 0) {
          hint = `（占用者: ${listeners.map((l) => `PID ${l.pid} ${l.name}`).join("、")}；它不属于本服务，需先停止占用者再重启）`;
        }
      } catch {
        // 查不到占用者就保持原话
      }
      throw new Error(`端口 ${service.port} 未能释放，重启失败${hint}`);
    }
  } else {
    await sleep(1000);
  }
  return startMicroservice(projectId, serviceId, true);
}

async function startMany(services: Microservice[], force: boolean): Promise<ServiceStartResult> {
  const result: ServiceStartResult = { started: [], failed: [] };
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

/** 启动项目下全部服务（按依赖拓扑排序；循环依赖时退回登记顺序）。 */
export async function startAllServices(projectId: string, force = false): Promise<ServiceStartResult> {
  const services = await listMicroservices(projectId);
  let ordered: Microservice[];
  try {
    ordered = topoSortWithin(services);
  } catch (cause) {
    logger.warn("项目服务依赖存在循环，按登记顺序启动:", describeError(cause));
    ordered = services;
  }
  return startMany(ordered, force);
}

/** 停止仍在运行的服务；给定 projectId 时只停该项目，否则停全部。返回被处理的运行记录。 */
export async function stopAllServices(projectId?: string): Promise<ServiceRuntimeRecord[]> {
  const store = loadServiceRuntimeStore();
  const scope = projectId ? new Set((await listMicroservices(projectId)).map((service) => service.id)) : null;
  const targets = Object.values(store).filter(
    (record) => evaluateRuntimeRecord(record) !== "stopped" && (!scope || scope.has(record.serviceId)),
  );
  await Promise.all(targets.map((record) => stopMicroservice(record.serviceId)));
  return targets;
}

export async function getStatuses(projectId: string): Promise<MicroserviceStatus[]> {
  const services = await listMicroservices(projectId);
  const store = loadServiceRuntimeStore();
  return Promise.all(
    services.map(async (service): Promise<MicroserviceStatus> => {
      const record = store[service.id];
      const derived = evaluateRuntimeRecord(record);
      if (derived === "stopped") {
        const exitState = readServiceExitState(serviceLogPath(service.id));
        const status: MicroserviceStatus = {
          id: service.id,
          name: service.name,
          status: "stopped",
          pid: null,
          healthStatus: "unknown",
          ...(exitState ? { lastExitCode: exitState.lastExitCode } : {}),
          portHeldBy: null,
        };
        // stopped 但端口仍有人服务 = 被外部进程占用——如实暴露，消除「说没启动但页面明明能访问」的歧义。
        if (service.port > 0) {
          const holder = await findStoppedPortHolder(service.port);
          if (holder) status.portHeldBy = holder;
        }
        return status;
      }
      // starting（启动中占位）按 running 展示，pid 尚未落盘
      const health = await probeHealth(service);
      return {
        id: service.id,
        name: service.name,
        status: "running",
        pid: record!.pid > 0 ? record!.pid : null,
        lastExitCode: null,
        healthStatus: derived === "running" ? health : "unknown",
        owner: serviceOwner(record),
      };
    }),
  );
}

/** 轻量状态：只看运行时进程表，不做端口占用与健康探测（用于总览轮询）。 */
export async function getQuickStatuses(projectId: string): Promise<MicroserviceStatus[]> {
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
        portHeldBy: null,
      } satisfies MicroserviceStatus;
    }
    return {
      id: service.id,
      name: service.name,
      status: "running",
      pid: record!.pid > 0 ? record!.pid : null,
      lastExitCode: null,
      healthStatus: "unknown",
      owner: serviceOwner(record),
    } satisfies MicroserviceStatus;
  });
}

export async function readRecentLogs(serviceId: string, lines: number): Promise<string> {
  return readLogTail(serviceLogPath(serviceId), lines);
}

export async function clearLogs(serviceId: string): Promise<void> {
  clearServiceLogs(serviceId);
}

/* ---------------- 服务定义 CRUD ---------------- */

export async function listMicroservices(projectId: string): Promise<Microservice[]> {
  return loadMicroservices(projectId).sort(
    (a, b) => a.sortOrder - b.sortOrder || a.createdAt.localeCompare(b.createdAt),
  );
}

export async function createMicroservice(projectId: string, input: MicroserviceInput): Promise<Microservice> {
  const service = buildNewMicroservice(projectId, input);
  await mutateMicroservicesFile(projectId, (services) => {
    services.push(service);
  });
  return service;
}

export async function updateMicroservice(
  projectId: string,
  id: string,
  input: MicroserviceInput,
): Promise<Microservice> {
  return mutateMicroservicesFile(projectId, (services) => {
    const index = services.findIndex((service) => service.id === id);
    if (index < 0) throw new Error(`服务不存在: ${id}`);
    const existing = services[index]!;
    // 部分更新：仅覆盖显式提供的字段；status/id/projectId/createdAt 不在 patch 类型中，天然保留
    const patch = normalizeMicroserviceInput(input);
    const merged: Microservice = { ...existing, ...patch, updatedAt: nowIso() };
    // 类型切换语义对齐旧端：→fastapi 清空 startCommand；→其它清空 venv/entry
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

export async function deleteMicroservice(projectId: string, id: string): Promise<void> {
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

export async function importBatch(
  projectId: string,
  inputs: MicroserviceInput[],
  skipDuplicates?: boolean,
): Promise<BatchImportResult> {
  // 批量导入整体持锁：批内去重与落盘在同一临界区，避免半批读-改-写交错
  return mutateMicroservicesFile(projectId, (services) => {
    const result: BatchImportResult = {
      total: inputs.length,
      imported: 0,
      importedIds: [],
      skipped: 0,
      errors: [],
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

export async function detectProjectAt(path: string): Promise<DetectedProject> {
  try {
    return await detectProjectAtImpl(path);
  } catch (cause) {
    logger.warn("detectProjectAt 探测失败:", path, describeError(cause));
    return {};
  }
}

export async function scanDirectoryForProjects(rootPath: string, maxDepth?: number): Promise<ScannedProject[]> {
  return scanDirectory(rootPath, { maxDepth });
}

/* ---------------- 服务组 ---------------- */

export async function listServiceGroups(projectId: string): Promise<ServiceGroup[]> {
  return loadServiceGroups(projectId).sort((a, b) => a.sortOrder - b.sortOrder);
}

export async function createServiceGroup(projectId: string, input: ServiceGroupInput): Promise<ServiceGroup> {
  if (input.name.trim().length === 0) throw new Error("服务组名称不能为空");
  const now = nowIso();
  const group: ServiceGroup = {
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
    ...(input.deploy ? { deploy: input.deploy } : {}),
    sortOrder: input.sortOrder ?? 0,
    color: input.color ?? null,
    icon: input.icon ?? null,
    createdAt: now,
    updatedAt: now,
  };
  // sortOrder 缺省在锁内取当前条数
  await mutateServiceGroupsFile(projectId, (groups) => {
    if (input.sortOrder === undefined) {
      group.sortOrder = groups.length;
    }
    groups.push(group);
  });
  return group;
}

export async function updateServiceGroup(
  projectId: string,
  id: string,
  input: ServiceGroupInput,
): Promise<ServiceGroup> {
  return mutateServiceGroupsFile(projectId, (groups) => {
    const index = groups.findIndex((group) => group.id === id);
    if (index < 0) throw new Error(`服务组不存在: ${id}`);
    const merged: ServiceGroup = {
      ...groups[index]!,
      ...input,
      name: input.name.trim(),
      id,
      projectId,
      updatedAt: nowIso(),
    };
    groups[index] = merged;
    return merged;
  });
}

export async function deleteServiceGroup(projectId: string, id: string): Promise<void> {
  await mutateServiceGroupsFile(projectId, (groups) => {
    const index = groups.findIndex((item) => item.id === id);
    if (index >= 0) groups.splice(index, 1);
  });
}

/** 启动给定服务集合（按依赖拓扑排序，已在运行的跳过；循环依赖时抛错）。 */
export async function startServiceSet(
  projectId: string,
  serviceIds: readonly string[],
  force = false,
): Promise<ServiceStartResult> {
  const wanted = new Set(serviceIds);
  const services = (await listMicroservices(projectId)).filter((service) => wanted.has(service.id));
  return startMany(topoSortWithin(services), force);
}

/** 停止给定服务集合（按数组顺序；服务 id 全局唯一，无需项目）。 */
export async function stopServiceSet(serviceIds: readonly string[]): Promise<void> {
  for (const serviceId of serviceIds) {
    await stopMicroservice(serviceId);
  }
}

export async function startServiceGroup(
  projectId: string,
  groupId: string,
  force = false,
): Promise<ServiceStartResult> {
  const group = (await listServiceGroups(projectId)).find((item) => item.id === groupId);
  if (!group) throw new Error(`服务组不存在: ${groupId}`);
  return startServiceSet(projectId, group.serviceIds, force);
}

export async function stopServiceGroup(projectId: string, groupId: string): Promise<void> {
  const group = (await listServiceGroups(projectId)).find((item) => item.id === groupId);
  if (!group) throw new Error(`服务组不存在: ${groupId}`);
  await stopServiceSet(group.serviceIds);
}

export async function restartServiceGroup(
  projectId: string,
  groupId: string,
): Promise<ServiceStartResult> {
  await stopServiceGroup(projectId, groupId);
  await sleep(1000);
  return startServiceGroup(projectId, groupId, true);
}
