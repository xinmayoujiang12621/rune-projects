import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { daemonRecordFile, distDir, runtimeDir } from "./paths.ts";
import { isPidAlive } from "./runtimeStore.ts";

/**
 * 守护进程（daemon.cjs）：面向没有扩展宿主的宿主（Cursor 等）。
 * 常驻于任何会话的进程树之外，承载拉起端点（服务跨会话持久）与浏览器面板；
 * 首次需要时由 MCP 进程经 `--detach` 中介拉起，空闲一段时间后自行退出（运行中的服务由各自的监督进程托管，不受影响）。
 * 本文件是 MCP 侧的客户端：登记文件的读写、拉起与等待。守护进程本体见 node/daemon.ts。
 */

const DAEMON_SCRIPT_ENV = "RUNE_PROJECTS_DAEMON_SCRIPT";
const SPAWN_TIMEOUT_MS = 20_000;

export interface DaemonRecord {
  pid: number;
  port: number;
  token: string;
  startedAt: string;
}

let daemonMode = false;
let spawning: Promise<DaemonRecord> | null = null;

/** MCP 入口以 `--daemon` 启动时打开：没有拉起端点时自动拉起守护进程，并暴露 open_panel。 */
export function enableDaemonMode(enabled = true): void {
  daemonMode = enabled;
}

export function daemonEnabled(): boolean {
  return daemonMode;
}

/** 守护进程脚本：与本入口同目录的 dist/daemon.cjs（测试可用环境变量覆写）。 */
export function daemonScriptPath(): string {
  const override = process.env[DAEMON_SCRIPT_ENV]?.trim();
  if (override) return override;
  return join(distDir(), "daemon.cjs");
}

export function readDaemonRecord(): DaemonRecord | null {
  let raw: string;
  try {
    raw = readFileSync(daemonRecordFile(), "utf-8");
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<DaemonRecord>;
    const { pid, port, token, startedAt } = parsed;
    if (
      typeof pid !== "number" ||
      !Number.isInteger(pid) ||
      typeof port !== "number" ||
      !Number.isInteger(port) ||
      typeof token !== "string" ||
      token.length < 16
    ) {
      return null;
    }
    return { pid, port, token, startedAt: typeof startedAt === "string" ? startedAt : "" };
  } catch {
    return null;
  }
}

/** 在世的守护进程登记（进程还活着）。 */
export function liveDaemon(): DaemonRecord | null {
  const record = readDaemonRecord();
  return record && isPidAlive(record.pid) ? record : null;
}

export function panelUrl(record: DaemonRecord): string {
  return `http://127.0.0.1:${record.port}/`;
}

/** 当前可用的面板地址；守护进程没在跑时为 null（不会为了拿地址去拉起）。 */
export function runningPanelUrl(): string | null {
  const record = liveDaemon();
  return record ? panelUrl(record) : null;
}

/** 确保守护进程在世并返回其登记；不在时经中介拉起（脱离当前进程树）并等它登记完毕。 */
export async function ensureDaemon(): Promise<DaemonRecord> {
  const running = liveDaemon();
  if (running) return running;
  spawning ??= spawnDaemon().finally(() => {
    spawning = null;
  });
  return spawning;
}

/** 拉起守护进程并打开浏览器面板，返回面板地址；浏览器打不开时只返回地址。 */
export async function openPanel(): Promise<{ url: string; opened: boolean }> {
  const url = panelUrl(await ensureDaemon());
  let opened = true;
  try {
    openInBrowser(url);
  } catch {
    opened = false;
  }
  return { url, opened };
}

async function spawnDaemon(): Promise<DaemonRecord> {
  const script = daemonScriptPath();
  if (!existsSync(script)) {
    throw new Error(`守护进程脚本缺失: ${script}（请重新构建并更新插件）`);
  }
  const env: NodeJS.ProcessEnv = { ...process.env };
  // 扩展宿主内 process.execPath 是 Electron 可执行文件，必须以 Node 模式运行
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = "1";
  mkdirSync(runtimeDir(), { recursive: true });
  await new Promise<void>((resolve, reject) => {
    const starter = spawn(process.execPath, [script, "--detach"], {
      env,
      // 不继承调用方的工作目录：守护进程常驻，攥着工作目录会让目录删不掉、改不了名
      cwd: runtimeDir(),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stderr = "";
    const timer = setTimeout(() => {
      starter.kill();
      reject(new Error("拉起守护进程超时"));
    }, SPAWN_TIMEOUT_MS);
    starter.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf-8");
    });
    starter.once("error", (error) => {
      clearTimeout(timer);
      reject(new Error(`拉起守护进程失败: ${String(error)}`));
    });
    starter.once("exit", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`守护进程中介进程启动失败 (code ${code}): ${stderr.trim() || "无输出"}`));
    });
  });
  const deadline = Date.now() + SPAWN_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const record = readDaemonRecord();
    if (record && isPidAlive(record.pid)) return record;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("守护进程启动超时（未写出登记文件）");
}

function openInBrowser(url: string): void {
  const [command, args] =
    process.platform === "win32"
      ? ["cmd.exe", ["/d", "/s", "/c", "start", "", url]]
      : process.platform === "darwin"
        ? ["open", [url]]
        : ["xdg-open", [url]];
  const child = spawn(command, args, { detached: true, stdio: "ignore", windowsHide: true });
  child.on("error", () => undefined);
  child.unref();
}
