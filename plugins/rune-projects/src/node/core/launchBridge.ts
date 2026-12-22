import { randomBytes } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { atomicWriteTextFile, withFileLock } from "./fileLock.ts";
import { createLogger } from "./logger.ts";
import { launchEndpointFile } from "./paths.ts";
import { isPidAlive } from "./runtimeStore.ts";
import type { SupervisorConfig } from "./services.ts";

/**
 * 拉起桥接：ZCode 在 Windows 上把会话级 MCP 进程放进 KILL_ON_JOB_CLOSE 的 Job Object，
 * 从 MCP 进程派生的任何进程（含监督进程）都会在会话结束时被系统一并杀掉。
 * 因此由不在该 Job 内的常驻进程开一个回环地址 + 令牌的端点，MCP 进程把「拉起服务监督进程」委托过去。
 * 端点的属主有两种：ZCode 扩展宿主（桌面端常驻进程）与守护进程（daemon.cjs，面向没有扩展宿主的宿主）。
 * 共享文件登记当前在世的属主，后来者不抢占活着的属主；属主退出或死亡后任何人都可以接管。
 * 端点不可用时调用方退回本地拉起。
 */

const logger = createLogger("launchBridge");

const REQUEST_TIMEOUT_MS = 20_000;
const MAX_BODY_BYTES = 4 * 1024 * 1024;
/** 属主定期补认领端点的间隔：对方（扩展宿主 ↔ 守护进程）退出后，最迟这么久接管回来。 */
export const ENDPOINT_CLAIM_INTERVAL_MS = 2_000;

export type LaunchEndpointOwner = "extension-host" | "daemon";

export interface LaunchEndpoint {
  pid: number;
  port: number;
  token: string;
  startedAt: string;
  owner?: LaunchEndpointOwner;
}

export function launchEndpointPath(): string {
  return launchEndpointFile();
}

export function readLaunchEndpoint(): LaunchEndpoint | null {
  let raw: string;
  try {
    raw = readFileSync(launchEndpointPath(), "utf-8");
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<LaunchEndpoint>;
    const { pid, port, token, startedAt, owner } = parsed;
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
    return {
      pid,
      port,
      token,
      startedAt: typeof startedAt === "string" ? startedAt : "",
      ...(owner === "daemon" || owner === "extension-host" ? { owner } : {}),
    };
  } catch {
    return null;
  }
}

function removeEndpointFile(endpoint: LaunchEndpoint): void {
  const current = readLaunchEndpoint();
  if (!current || current.pid !== endpoint.pid || current.token !== endpoint.token) return;
  try {
    rmSync(launchEndpointPath(), { force: true });
  } catch {
    // 清理失败不影响退出
  }
}

export type LaunchOwner = LaunchEndpointOwner | "session";

/** 当前新启动的服务会由谁托管：端点属主在世则为其类型，否则只能随会话（session）。 */
export function launchOwner(): LaunchOwner {
  const endpoint = readLaunchEndpoint();
  if (!endpoint || !isPidAlive(endpoint.pid)) return "session";
  return endpoint.owner ?? "extension-host";
}

export async function requestRemoteLaunch(config: SupervisorConfig, endpoint: LaunchEndpoint): Promise<number> {
  const response = await fetch(`http://127.0.0.1:${endpoint.port}/launch`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${endpoint.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(config),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const payload = (await response.json().catch(() => ({}))) as { pid?: unknown; error?: unknown };
  if (!response.ok || typeof payload.pid !== "number" || !Number.isInteger(payload.pid)) {
    const message = typeof payload.error === "string" && payload.error ? payload.error : `HTTP ${response.status}`;
    const owner = endpoint.owner ?? "extension-host";
    throw new Error(`经${owner === "daemon" ? "守护进程" : "扩展宿主"}拉起端点失败：${message}`);
  }
  return payload.pid;
}

export function readJsonBody(request: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("请求体过大"));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf-8")));
      } catch {
        reject(new Error("请求体不是合法 JSON"));
      }
    });
    request.on("error", reject);
  });
}

export function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  response.end(JSON.stringify(body));
}

/** 回环端点只认指向自己的 Host 头：防 DNS 重绑定（恶意域名解析到 127.0.0.1 后把端点当同源读）。 */
export function isLoopbackHost(request: IncomingMessage, port: number): boolean {
  const host = request.headers.host;
  return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
}

export interface LaunchServerOptions {
  owner: LaunchEndpointOwner;
  /** 先于拉起路由处理的附加路由（守护进程的面板接口）；返回 true 表示已响应，否则交给拉起路由。 */
  route?: (
    request: IncomingMessage,
    response: ServerResponse,
    endpoint: LaunchEndpoint,
  ) => Promise<boolean>;
  /** 每个到达的请求都会调用（守护进程据此判断是否空闲）。 */
  onRequest?: () => void;
}

export interface LaunchServer {
  endpoint: LaunchEndpoint;
  /** 共享文件当前是否指向本进程。 */
  claimed(): boolean;
  /** 让共享文件指向自己：已有活着的其他属主时不抢占。返回调用后自己是否持有。 */
  claim(): Promise<boolean>;
  close(): Promise<void>;
}

/** 在 127.0.0.1 随机端口上开拉起端点，并在没有其他活着的属主时把 {pid, port, token} 发布到共享文件。 */
export async function startLaunchServer(
  launch: (config: SupervisorConfig) => Promise<number>,
  options: LaunchServerOptions,
): Promise<LaunchServer> {
  const endpoint: LaunchEndpoint = {
    pid: process.pid,
    port: 0,
    token: randomBytes(32).toString("hex"),
    startedAt: new Date().toISOString(),
    owner: options.owner,
  };

  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    options.onRequest?.();
    if (!isLoopbackHost(request, endpoint.port)) {
      sendJson(response, 403, { error: "forbidden host" });
      return;
    }
    if (options.route && (await options.route(request, response, endpoint))) return;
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
      const config = (await readJsonBody(request)) as Partial<SupervisorConfig>;
      if (
        !config ||
        typeof config !== "object" ||
        !config.command ||
        typeof config.command.file !== "string" ||
        !Array.isArray(config.command.args) ||
        typeof config.serviceId !== "string" ||
        typeof config.logFile !== "string" ||
        typeof config.runtimeFile !== "string"
      ) {
        sendJson(response, 400, { error: "拉起请求缺少必要字段" });
        return;
      }
      const pid = await launch(config as SupervisorConfig);
      sendJson(response, 200, { pid });
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      logger.warn("拉起服务失败:", message);
      sendJson(response, 500, { error: message });
    }
  };

  const server: Server = createServer((request, response) => {
    void handle(request, response);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("无法获取拉起端点端口");
  }
  endpoint.port = address.port;
  const publish = (): Promise<boolean> =>
    withFileLock(launchEndpointPath(), async () => {
      const current = readLaunchEndpoint();
      if (current && current.pid !== process.pid && isPidAlive(current.pid)) return false;
      await atomicWriteTextFile(launchEndpointPath(), `${JSON.stringify(endpoint, null, 2)}\n`);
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
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}
