import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { readDaemonRecord, type DaemonRecord } from "./core/daemon.ts";
import { atomicWriteTextFile, withFileLock } from "./core/fileLock.ts";
import {
  ENDPOINT_CLAIM_INTERVAL_MS,
  readJsonBody,
  sendJson,
  startLaunchServer,
  type LaunchEndpoint,
} from "./core/launchBridge.ts";
import { daemonLogFile, daemonRecordFile, distDir, runtimeDir } from "./core/paths.ts";
import { isPidAlive } from "./core/runtimeStore.ts";
import * as serviceStore from "./core/services.ts";
import { mergeUserEnvironment } from "./core/userEnv.ts";
import { createPanelTools, type ViewTool } from "./panelTools.ts";

/**
 * 守护进程本体：脱离任何会话的进程树常驻（经 `--detach` 中介二次 spawn 拉起），面向没有扩展宿主的宿主（Cursor 等）。
 * - 拉起端点：MCP 进程把「拉起服务监督进程」委托到这里，服务跨会话持久。端点已有活着的属主（ZCode 扩展宿主）
 *   时不抢占，对方退出后下一拍接管；
 * - 浏览器面板：在同一个回环端口上托管 dist/panel.html，面板经 /api/tool 调面板工具；
 * - 单实例：同一数据根只跑一个，后来者发现已有活着的实例即退出；
 * - 空闲退出：一段时间没有任何请求就自行退出；运行中的服务由各自的监督进程托管，不受影响。
 */

const DEFAULT_IDLE_MS = 15 * 60_000;
const MIN_IDLE_MS = 1_000;
const IDLE_ENV = "RUNE_PROJECTS_DAEMON_IDLE_MS";
const TOKEN_PLACEHOLDER = "__RUNE_PANEL_TOKEN__";
const PANEL_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src data:",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

function log(message: string): void {
  try {
    mkdirSync(runtimeDir(), { recursive: true });
    appendFileSync(daemonLogFile(), `[${new Date().toISOString()}] ${message}\n`);
  } catch {
    // 日志写不进去不能拖垮守护进程
  }
}

function idleTimeoutMs(): number {
  const parsed = Number(process.env[IDLE_ENV]);
  return Number.isFinite(parsed) && parsed >= MIN_IDLE_MS ? parsed : DEFAULT_IDLE_MS;
}

/** 单实例：登记文件里已有活着的别的守护进程时不登记自己。 */
function claimSlot(record: DaemonRecord): Promise<boolean> {
  return withFileLock(daemonRecordFile(), async () => {
    const current = readDaemonRecord();
    if (current && current.pid !== process.pid && isPidAlive(current.pid)) return false;
    await atomicWriteTextFile(daemonRecordFile(), `${JSON.stringify(record, null, 2)}\n`);
    return true;
  });
}

async function releaseSlot(record: DaemonRecord): Promise<void> {
  await withFileLock(daemonRecordFile(), async () => {
    const current = readDaemonRecord();
    if (!current || current.pid !== record.pid || current.token !== record.token) return;
    await rm(daemonRecordFile(), { force: true });
  });
}

async function callTool(
  request: IncomingMessage,
  response: ServerResponse,
  tools: Record<string, ViewTool>,
): Promise<void> {
  const body = (await readJsonBody(request)) as { name?: unknown; args?: unknown } | null;
  if (!body || typeof body.name !== "string") throw new Error("面板调用缺少 name");
  if (!Object.hasOwn(tools, body.name)) {
    sendJson(response, 404, { error: `未知面板工具: ${body.name}` });
    return;
  }
  const args =
    body.args && typeof body.args === "object" && !Array.isArray(body.args)
      ? (body.args as Record<string, unknown>)
      : {};
  try {
    const value = await tools[body.name].run(args);
    sendJson(response, 200, { content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value });
  } catch (cause) {
    sendJson(response, 200, {
      isError: true,
      content: [{ type: "text", text: cause instanceof Error ? cause.message : String(cause) }],
    });
  }
}

/** 面板路由：页面本身只认回环 Host（令牌随页面下发），接口一律要令牌；其余请求交回拉起路由。 */
function panelRoute(panelHtml: string, tools: Record<string, ViewTool>) {
  return async (request: IncomingMessage, response: ServerResponse, endpoint: LaunchEndpoint): Promise<boolean> => {
    const url = (request.url ?? "/").split("?")[0];
    if (request.method === "GET" && (url === "/" || url === "/index.html")) {
      response.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Security-Policy": PANEL_CSP,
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

/** 中介模式：先补全用户环境（此刻还在 MCP 的进程链上，能回溯到宿主），再脱离进程树 spawn 守护进程，回显 pid 后即退。 */
async function detach(): Promise<void> {
  await mergeUserEnvironment();
  mkdirSync(runtimeDir(), { recursive: true });
  const child = spawn(process.execPath, [__filename], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    cwd: runtimeDir(),
  });
  child.unref();
  child.once("error", (error) => {
    process.stderr.write(`spawn daemon failed: ${String(error)}\n`);
    process.exit(1);
  });
  process.stdout.write(`${child.pid ?? 0}\n`, () => process.exit(0));
}

async function run(): Promise<void> {
  mkdirSync(runtimeDir(), { recursive: true });
  let panelHtml: string;
  try {
    panelHtml = readFileSync(join(distDir(), "panel.html"), "utf8");
  } catch {
    log("fatal: dist/panel.html 缺失，无法提供面板");
    process.exit(1);
  }
  let lastActivity = Date.now();
  const server = await startLaunchServer((config) => serviceStore.launchLocalSupervisor(config), {
    owner: "daemon",
    route: panelRoute(panelHtml, createPanelTools()),
    onRequest: () => {
      lastActivity = Date.now();
    },
  });
  const record: DaemonRecord = {
    pid: process.pid,
    port: server.endpoint.port,
    token: server.endpoint.token,
    startedAt: server.endpoint.startedAt,
  };
  if (!(await claimSlot(record))) {
    await server.close();
    return;
  }
  const idleMs = idleTimeoutMs();
  log(`started: pid ${process.pid}, panel http://127.0.0.1:${record.port}/, idle ${idleMs}ms`);

  let stopping = false;
  let timer: NodeJS.Timeout | undefined;
  const shutdown = async (reason: string): Promise<void> => {
    if (stopping) return;
    stopping = true;
    clearInterval(timer);
    await releaseSlot(record);
    await server.close();
    log(`stopped (${reason})`);
    process.exit(0);
  };
  timer = setInterval(() => {
    // 端点被别的属主接手（ZCode 桌面端启动）时不去抢；对方退出后在这里接管回来
    if (!server.claimed()) void server.claim().catch(() => undefined);
    if (Date.now() - lastActivity >= idleMs) void shutdown("idle");
  }, Math.min(ENDPOINT_CLAIM_INTERVAL_MS, idleMs));
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.on(signal, () => void shutdown(signal));
  }
  process.on("uncaughtException", (error) => log(`uncaught: ${String(error)}`));
  process.on("unhandledRejection", (cause) => log(`unhandled rejection: ${String(cause)}`));
}

function main(): void {
  if (process.argv.includes("--detach")) {
    void detach();
    return;
  }
  run().catch((error) => {
    log(`fatal: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
    process.exit(1);
  });
}

main();
