/**
 * 目录扫描静态检测：递归识别可导入的微服务候选（Python/FastAPI、Node/React/Next/Vue、
 * Tauri、Rust、Go、Java、PHP、.NET）并推断端口与 venv。行为与 Rune 客户端
 * packages/services/src/x9/projectScanner.ts 保持一致；纯 node:fs/promises 异步 IO。
 */
import { readdir, readFile, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { createLogger } from "./logger.ts";
import type { ScannedProject } from "./types.ts";

const logger = createLogger("scanner");

export interface ScanOptions {
  maxDepth: number;
  maxDirs: number;
}

export const SCAN_DEFAULT_MAX_DEPTH = 4;
export const SCAN_DEFAULT_MAX_DIRS = 4000;

/** 对齐旧端 ScanOptions::with_max_depth 的 clamp(1, 6)。 */
export function clampScanDepth(depth: number | undefined): number {
  const value = depth ?? SCAN_DEFAULT_MAX_DEPTH;
  return Math.min(6, Math.max(1, Math.trunc(value)));
}

const PRUNE_DIRS = new Set([
  "node_modules", ".git", ".svn", ".hg", "target", "dist", "build", "out", ".next",
  ".nuxt", "venv", ".venv", "env", "__pycache__", ".idea", ".vscode", "coverage",
  ".turbo", ".cache", "vendor", "bin", "obj", ".tox", ".mypy_cache", ".pytest_cache",
  ".gradle", ".mvn", ".angular",
]);

const WORKSPACE_MARKER_FILES = ["pnpm-workspace.yaml", "lerna.json", "turbo.json", "nx.json", "rush.json"];

const VITE_CONFIG_FILES = [
  "vite.config.ts",
  "vite.config.js",
  "vite.config.mts",
  "vite.config.mjs",
  "vite.config.cts",
  "vite.config.cjs",
];

const NEXT_CONFIG_FILES = ["next.config.js", "next.config.mjs", "next.config.ts"];

const PROJECT_MARKER_FILES = [
  "package.json",
  "pyproject.toml",
  "requirements.txt",
  "Cargo.toml",
  "go.mod",
  "pom.xml",
  "build.gradle",
  "build.gradle.kts",
  "composer.json",
];

const GENERIC_PROJECT_NAMES = new Set([
  "backend", "frontend", "server", "client", "api", "app", "web", "service",
  "admin", "portal", "worker", "mobile", "shared", "common",
]);

const PY_ENTRY_CANDIDATES = ["main.py", "app.py", "application.py", "server.py"];

const PORT_MIN = 1024;
const PORT_MAX = 65535;

/* ---------------- fs 原语（异步 IO） ---------------- */

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

async function isDir(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

async function readText(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf-8");
  } catch {
    return null;
  }
}

async function readJson(path: string): Promise<Record<string, unknown> | null> {
  const text = await readText(path);
  if (text === null) return null;
  try {
    const value: unknown = JSON.parse(text);
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/* ---------------- 路径与命名 ---------------- */

function dirName(dir: string): string {
  const trimmed = dir.replace(/[\\/]+$/, "");
  const base = basename(trimmed);
  return base.length > 0 ? base : dir;
}

function parentDirName(dir: string): string {
  const trimmed = dir.replace(/[\\/]+$/, "");
  return basename(dirname(trimmed));
}

/** 通用名限定：backend/frontend/web 等通用名加父目录前缀（对齐旧端 qualify_generic_name）。 */
export function qualifyGenericName(dir: string, name: string): string {
  if (!GENERIC_PROJECT_NAMES.has(name.toLowerCase())) return name;
  const parent = parentDirName(dir).trim();
  if (parent.length === 0 || parent.toLowerCase() === name.toLowerCase()) return name;
  return `${parent}-${name}`;
}

/** 读取 toml 的 [project]/[package] name（对齐旧端 read_toml_name 的宽松行扫描）。 */
export function readTomlName(text: string): string | undefined {
  let inSection = false;
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (t.startsWith("[")) {
      inSection = t === "[package]" || t === "[project]";
      continue;
    }
    if (inSection && t.startsWith("name")) {
      const val = t.split("=")[1];
      if (val === undefined) continue;
      const v = val.trim().replace(/^["']+|["']+$/g, "").trim();
      if (v.length > 0) return v;
    }
  }
  return undefined;
}

/* ---------------- 端口解析原语 ---------------- */

function isAsciiAlnum(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

/** 严格整数字符串（对齐 Rust str::parse::<i64> 的全串匹配）。 */
function parsePortNumber(text: string): number | undefined {
  if (!/^[+-]?\d+$/.test(text)) return undefined;
  const value = Number(text);
  if (!Number.isSafeInteger(value)) return undefined;
  return value >= PORT_MIN && value <= PORT_MAX ? value : undefined;
}

/**
 * keyed 端口：词边界（前后非字母数字下划线）的 key + `:`/`=` + 数字。
 * 不匹配 import/transport 等包含串；非法值继续向后找下一处（对齐旧端 parse_keyed_port）。
 */
export function parseKeyedPort(text: string, key: string): number | undefined {
  let start = 0;
  while (start <= text.length) {
    const pos = text.indexOf(key, start);
    if (pos < 0) return undefined;
    const beforeOk = pos === 0 || (!isAsciiAlnum(text.charCodeAt(pos - 1)) && text[pos - 1] !== "_");
    const after = pos + key.length;
    const afterOk = after >= text.length || (!isAsciiAlnum(text.charCodeAt(after)) && text[after] !== "_");
    if (beforeOk && afterOk) {
      let rest = text.slice(after).trimStart();
      if (rest.startsWith(":") || rest.startsWith("=")) {
        rest = rest.slice(1).trimStart();
        const digits = /^\d+/.exec(rest)?.[0] ?? "";
        const port = parsePortNumber(digits);
        if (port !== undefined) return port;
      }
    }
    start = after;
  }
  return undefined;
}

function trimToken(token: string, chars: string): string {
  let result = token;
  while (result.length > 0 && chars.includes(result[0]!)) result = result.slice(1);
  while (result.length > 0 && chars.includes(result[result.length - 1]!)) result = result.slice(0, -1);
  return result;
}

/** 旗标端口：--port=N / --port N / -p N（对齐旧端 parse_flag_port）。 */
export function parseFlagPort(text: string): number | undefined {
  const tokens = text.split(/\s+/);
  for (let i = 0; i < tokens.length; i += 1) {
    const token = trimToken(tokens[i]!, "\"',");
    if (token.startsWith("--port=")) {
      const port = parsePortNumber(token.slice("--port=".length));
      if (port !== undefined) return port;
    } else if (token === "--port" || token === "-p") {
      const next = tokens[i + 1];
      if (next !== undefined) {
        const port = parsePortNumber(trimToken(next, "\"',"));
        if (port !== undefined) return port;
      }
    }
  }
  return undefined;
}

/** dev 脚本中的 --config 指向（对齐旧端 config_path_from_script）。 */
export function configPathFromScript(script: string): string | undefined {
  const tokens = script.split(/\s+/);
  for (let i = 0; i < tokens.length; i += 1) {
    const token = trimToken(tokens[i]!, "\"'");
    if (token === "--config") {
      const next = tokens[i + 1];
      if (next !== undefined) {
        const value = trimToken(next, "\"'");
        if (value.length > 0) return value;
      }
    } else if (token.startsWith("--config=")) {
      const value = trimToken(token.slice("--config=".length), "\"'");
      if (value.length > 0) return value;
    }
  }
  return undefined;
}

/* ---------------- package.json 辅助 ---------------- */

/** dev 脚本解析：有 dev 只取 dev，否则全部 dev:* 按 key 排序（对齐旧端 resolve_dev_scripts）。 */
export function resolveDevScripts(scripts: unknown): Array<[string, string]> {
  if (!isRecord(scripts)) return [];
  const dev = scripts.dev;
  if (typeof dev === "string") return [["dev", dev]];
  const prefixed: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(scripts)) {
    if (key.startsWith("dev:") && typeof value === "string") prefixed.push([key, value]);
  }
  prefixed.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return prefixed;
}

/** 非空 workspaces 数组标记（对齐旧端 pkg_has_workspaces）。 */
export function pkgHasWorkspaces(pkg: Record<string, unknown>): boolean {
  return Array.isArray(pkg.workspaces) && pkg.workspaces.length > 0;
}

/** 编排壳：dev 含 concurrently 且任一 script 含 `cd `（对齐旧端 is_orchestrator_wrapper）。 */
export function isOrchestratorWrapper(pkg: Record<string, unknown>): boolean {
  const scripts = pkg.scripts;
  if (!isRecord(scripts)) return false;
  const dev = scripts.dev;
  const devHasConcurrently = typeof dev === "string" && dev.includes("concurrently");
  if (!devHasConcurrently) return false;
  return Object.values(scripts).some((value) => typeof value === "string" && value.includes("cd "));
}

/* ---------------- python（fastapi） ---------------- */

/** venv 发现：自 dir 向上最多 maxUp 级父目录，验证 python 可执行文件存在。 */
export async function findVenv(dir: string, maxUp: number): Promise<string | undefined> {
  const pythonRel = process.platform === "win32" ? join("Scripts", "python.exe") : join("bin", "python");
  let current: string | undefined = dir.replace(/[\\/]+$/, "");
  let up = 0;
  while (current) {
    for (const name of [".venv", "venv"]) {
      const candidate = join(current, name);
      if (await isFile(join(candidate, pythonRel))) return candidate;
    }
    if (up >= maxUp) break;
    up += 1;
    const parent = dirname(current);
    current = parent === current ? undefined : parent;
  }
  return undefined;
}

interface PyEntryProbe {
  entryPoint: string;
  framework?: string;
  entryFile?: string;
}

async function detectFastapiEntry(dir: string): Promise<PyEntryProbe> {
  for (const candidate of PY_ENTRY_CANDIDATES) {
    const text = await readText(join(dir, candidate));
    if (text === null) continue;
    const framework = text.includes("FastAPI(") ? "fastapi" : text.includes("Flask(") ? "flask" : undefined;
    if (framework) {
      return { entryPoint: `${candidate.replace(/\.py$/, "")}:app`, framework, entryFile: candidate };
    }
  }
  return { entryPoint: "main:app" };
}

async function detectPythonPort(entryPath: string): Promise<number | undefined> {
  const text = await readText(entryPath);
  if (text === null) return undefined;
  return parseKeyedPort(text, "port") ?? parseFlagPort(text);
}

async function detectPython(dir: string): Promise<ScannedProject> {
  const [hasPyproject, hasRequirements] = await Promise.all([
    isFile(join(dir, "pyproject.toml")),
    isFile(join(dir, "requirements.txt")),
  ]);
  let name = dirName(dir);
  if (hasPyproject) {
    const pyproject = await readText(join(dir, "pyproject.toml"));
    name = (pyproject ? readTomlName(pyproject) : undefined) ?? dirName(dir);
  }
  const venvPath = await findVenv(dir, 3);
  const probe = await detectFastapiEntry(dir);
  const port = probe.entryFile ? ((await detectPythonPort(join(dir, probe.entryFile))) ?? 0) : 0;
  const techStack = ["python"];
  if (probe.framework) techStack.push(probe.framework);
  const evidence: string[] = [];
  if (hasPyproject) evidence.push("pyproject.toml");
  if (hasRequirements) evidence.push("requirements.txt");
  if (port > 0) evidence.push(`port=${port}`);
  const confidence = venvPath ? 0.9 : 0.55;
  if (!venvPath) evidence.push("no-venv:用户需配置");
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
    evidence,
  };
}

/* ---------------- node（react） ---------------- */

const NODE_DEP_TECH: Array<[string, string]> = [
  ["react", "react"],
  ["vue", "vue"],
  ["next", "next"],
  ["nuxt", "nuxt"],
  ["vite", "vite"],
  ["express", "express"],
];

/** node 端口推断（导出供单测对齐旧端 detect_node_port 场景）。 */
export async function detectNodePort(dir: string, devScript: string, _isNext: boolean): Promise<number> {
  const flagPort = parseFlagPort(devScript);
  if (flagPort !== undefined) return flagPort;
  const configPath = configPathFromScript(devScript);
  if (configPath) {
    const text = await readText(join(dir, configPath));
    if (text !== null) {
      const port = parseKeyedPort(text, "port");
      if (port !== undefined) return port;
    }
  }
  for (const configFile of VITE_CONFIG_FILES) {
    const path = join(dir, configFile);
    if (!(await isFile(path))) continue;
    const text = await readText(path);
    if (text !== null) {
      const port = parseKeyedPort(text, "port");
      if (port !== undefined) return port;
    }
  }
  return 0;
}

async function detectNode(dir: string): Promise<ScannedProject[]> {
  const pkg = await readJson(join(dir, "package.json"));
  if (!pkg) return [];
  const baseName = typeof pkg.name === "string" && pkg.name.length > 0 ? pkg.name : dirName(dir);
  const devScripts = resolveDevScripts(pkg.scripts);
  if (devScripts.length === 0) return [];
  const [hasPnpmLock, hasYarnLock, hasNpmLock] = await Promise.all([
    isFile(join(dir, "pnpm-lock.yaml")),
    isFile(join(dir, "yarn.lock")),
    isFile(join(dir, "package-lock.json")),
  ]);
  const [runner, confidence] = hasPnpmLock
    ? (["pnpm", 0.95] as const)
    : hasYarnLock
      ? (["yarn", 0.9] as const)
      : hasNpmLock
        ? (["npm", 0.9] as const)
        : (["npm", 0.7] as const);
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
  const out: ScannedProject[] = [];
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
      evidence,
    });
  }
  return out;
}

/* ---------------- custom 系列 ---------------- */

async function detectCargo(dir: string): Promise<ScannedProject> {
  const text = (await readText(join(dir, "Cargo.toml"))) ?? "";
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
    evidence: ["Cargo.toml"],
  };
}

async function detectGo(dir: string): Promise<ScannedProject> {
  const goSum = (await readText(join(dir, "go.sum"))) ?? "";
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
    evidence: ["go.mod"],
  };
}

async function detectMaven(dir: string): Promise<ScannedProject> {
  const text = (await readText(join(dir, "pom.xml"))) ?? "";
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
    evidence: ["pom.xml"],
  };
}

async function detectGradle(dir: string): Promise<ScannedProject> {
  const gradleFile = (await isFile(join(dir, "build.gradle"))) ? "build.gradle" : "build.gradle.kts";
  const text = (await readText(join(dir, gradleFile))) ?? "";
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
    evidence: [gradleFile],
  };
}

async function detectComposer(dir: string): Promise<ScannedProject> {
  const text = (await readText(join(dir, "composer.json"))) ?? "";
  const isLaravel = text.includes("laravel/framework") || (await isFile(join(dir, "artisan")));
  const techStack = ["php"];
  if (isLaravel) techStack.push("laravel");
  return {
    name: dirName(dir),
    path: dir,
    serviceType: "custom",
    startCommand: isLaravel ? "php artisan serve" : "php -S 0.0.0.0:8000",
    venvPath: null,
    entryPoint: null,
    suggestedPort: 8000,
    techStack,
    confidence: isLaravel ? 0.7 : 0.6,
    evidence: ["composer.json"],
  };
}

function detectDotnet(dir: string): ScannedProject {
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
    evidence: ["*.csproj"],
  };
}

async function hasCsprojFile(dir: string): Promise<boolean> {
  try {
    const entries = await readdir(dir);
    return entries.some((name) => name.endsWith(".csproj"));
  } catch {
    return false;
  }
}

/* ---------------- detectAt 与 umbrella 判定 ---------------- */

/** Tauri 桌面客户端：@tauri-apps/cli 依赖或 src-tauri/tauri.conf.json 识别；
 * 启动命令依次找 tauri:dev / tauri / 含 tauri 的 dev 脚本，缺省按最常见约定给 pnpm run tauri:dev。 */
async function detectTauri(dir: string): Promise<ScannedProject | null> {
  const pkg = await readJson(join(dir, "package.json"));
  if (!pkg) return null;
  const deps = {
    ...(isRecord(pkg.dependencies) ? pkg.dependencies : {}),
    ...(isRecord(pkg.devDependencies) ? pkg.devDependencies : {}),
  };
  const hasCli = "@tauri-apps/cli" in deps;
  const hasConf = await isFile(join(dir, "src-tauri", "tauri.conf.json"));
  if (!hasCli && !hasConf) return null;
  const scripts = isRecord(pkg.scripts) ? pkg.scripts : {};
  const [hasPnpmLock, hasYarnLock, hasNpmLock] = await Promise.all([
    isFile(join(dir, "pnpm-lock.yaml")),
    isFile(join(dir, "yarn.lock")),
    isFile(join(dir, "package-lock.json")),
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
    evidence,
  };
}

async function detectAtInner(dir: string): Promise<ScannedProject[]> {
  if ((await isFile(join(dir, "pyproject.toml"))) || (await isFile(join(dir, "requirements.txt")))) {
    return [await detectPython(dir)];
  }
  if (await isFile(join(dir, "package.json"))) {
    const tauri = await detectTauri(dir);
    if (tauri) return [tauri];
    const detected = await detectNode(dir);
    if (detected.length > 0) return detected;
  }
  if (await isFile(join(dir, "Cargo.toml"))) return [await detectCargo(dir)];
  if (await isFile(join(dir, "go.mod"))) return [await detectGo(dir)];
  if (await isFile(join(dir, "pom.xml"))) return [await detectMaven(dir)];
  if ((await isFile(join(dir, "build.gradle"))) || (await isFile(join(dir, "build.gradle.kts")))) {
    return [await detectGradle(dir)];
  }
  if (await isFile(join(dir, "composer.json"))) return [await detectComposer(dir)];
  if (await hasCsprojFile(dir)) return [detectDotnet(dir)];
  return [];
}

/** 单目录类型探测（对齐旧端 detect_at：检测结果逐个做通用名限定）。 */
export async function detectAt(dir: string): Promise<ScannedProject[]> {
  const projects = await detectAtInner(dir);
  for (const project of projects) {
    project.name = qualifyGenericName(dir, project.name);
  }
  return projects;
}

async function hasLocalAppConfig(dir: string): Promise<boolean> {
  for (const file of [...VITE_CONFIG_FILES, ...NEXT_CONFIG_FILES]) {
    if (await isFile(join(dir, file))) return true;
  }
  return false;
}

async function hasProjectMarker(dir: string): Promise<boolean> {
  for (const file of PROJECT_MARKER_FILES) {
    if (await isFile(join(dir, file))) return true;
  }
  return hasCsprojFile(dir);
}

async function countProjectChildren(dir: string): Promise<number> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  let count = 0;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (PRUNE_DIRS.has(entry.name)) continue;
    if (await hasProjectMarker(join(dir, entry.name))) count += 1;
  }
  return count;
}

/** umbrella（容器目录）判定：对齐旧端 is_umbrella_dir。 */
export async function isUmbrellaDir(dir: string, detected: ScannedProject): Promise<boolean> {
  for (const file of WORKSPACE_MARKER_FILES) {
    if (await isFile(join(dir, file))) return true;
  }
  if (detected.serviceType !== "react") return false;
  const pkg = await readJson(join(dir, "package.json"));
  if (pkg && (pkgHasWorkspaces(pkg) || isOrchestratorWrapper(pkg))) return true;
  const scripts = pkg?.scripts;
  const dev = isRecord(scripts) ? scripts.dev : undefined;
  const devDelegates = typeof dev === "string" && dev.includes("cd ");
  return !devDelegates && !(await hasLocalAppConfig(dir)) && (await countProjectChildren(dir)) >= 2;
}

/* ---------------- 目录扫描 ---------------- */

/**
 * 扫描根目录下的可运行子项目（对齐旧端 scan_directory）：
 * 栈式遍历、剪枝目录、maxDepth/maxDirs 限制；detected 非空且非 umbrella 时收录并停止下钻。
 */
export async function scanDirectory(root: string, options?: Partial<ScanOptions>): Promise<ScannedProject[]> {
  if (!(await isDir(root))) {
    throw new Error(`路径不存在或不是目录: ${root}`);
  }
  const maxDepth = clampScanDepth(options?.maxDepth);
  const maxDirs = Math.max(1, Math.trunc(options?.maxDirs ?? SCAN_DEFAULT_MAX_DIRS));
  const results: ScannedProject[] = [];
  let visited = 0;
  const queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
  while (queue.length > 0) {
    const { dir, depth } = queue.pop()!;
    visited += 1;
    if (visited > maxDirs) {
      logger.warn(`projectScanner 达到 maxDirs 上限 ${maxDirs}，扫描中止于 ${dir}`);
      break;
    }
    const detected = await detectAt(dir);
    if (detected.length > 0) {
      if (await isUmbrellaDir(dir, detected[0]!)) {
        logger.debug(`projectScanner: ${dir} 是容器目录，继续下钻子目录`);
      } else {
        results.push(...detected);
        continue;
      }
    }
    if (depth >= maxDepth) continue;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    const subdirs: string[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (PRUNE_DIRS.has(entry.name)) continue;
      subdirs.push(entry.name);
    }
    subdirs.sort();
    for (const name of subdirs) {
      queue.push({ dir: join(dir, name), depth: depth + 1 });
    }
  }
  return results;
}
