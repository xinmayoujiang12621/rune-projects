import { randomBytes } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import { atomicWriteTextFile } from "./fileLock.ts";
import { createLogger } from "./logger.ts";
import { configDir } from "./paths.ts";
import { isPidAlive } from "./runtimeStore.ts";
import type { SupervisorConfig } from "./services.ts";

/**
 * 拉起桥接：ZCode 在 Windows 上把会话级 MCP 进程放进 KILL_ON_JOB_CLOSE 的 Job Object，
 * 从 MCP 进程派生的任何进程（含监督进程）都会在会话结束时被系统一并杀掉。
 * 因此由不在该 Job 内的扩展宿主（桌面端常驻进程）开一个回环地址 + 令牌的端点，
 * MCP 进程把「拉起服务监督进程」委托过去；端点不可用（纯 CLI 场景）时调用方退回本地拉起。
 */

const logger = createLogger("launchBridge");

const ENDPOINT_FILE = "rune-projects-launch.json";
const REQUEST_TIMEOUT_MS = 20_000;
const MAX_BODY_BYTES = 4 * 1024 * 1024;

export interface LaunchEndpoint {
  pid: number;
  port: number;
  token: string;
  startedAt: string;
}

export function launchEndpointPath(): string {
  return join(configDir(), ENDPOINT_FILE);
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

function removeEndpointFile(endpoint: LaunchEndpoint): void {
  const current = readLaunchEndpoint();
  if (!current || current.pid !== endpoint.pid || current.token !== endpoint.token) return;
  try {
    rmSync(launchEndpointPath(), { force: true });
  } catch {
    // 清理失败不影响退出
  }
}

export type LaunchOwner = "extension-host" | "session";

/** 当前新启动的服务会由谁托管：扩展宿主在世则为 extension-host，否则只能随会话（session）。 */
export function launchOwner(): LaunchOwner {
  const endpoint = readLaunchEndpoint();
  return endpoint && isPidAlive(endpoint.pid) ? "extension-host" : "session";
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
    throw new Error(`扩展宿主拉起端点失败：${message}`);
  }
  return payload.pid;
}

function readJsonBody(request: IncomingMessage): Promise<unknown> {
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

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

export interface LaunchServer {
  endpoint: LaunchEndpoint;
  close(): Promise<void>;
}

/** 扩展宿主调用：在 127.0.0.1 随机端口上开拉起端点，并把 {pid, port, token} 写到共享文件。 */
export async function startLaunchServer(
  launch: (config: SupervisorConfig) => Promise<number>,
): Promise<LaunchServer> {
  const endpoint: LaunchEndpoint = {
    pid: process.pid,
    port: 0,
    token: randomBytes(32).toString("hex"),
    startedAt: new Date().toISOString(),
  };

  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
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
  await atomicWriteTextFile(launchEndpointPath(), `${JSON.stringify(endpoint, null, 2)}\n`);

  return {
    endpoint,
    close: async () => {
      removeEndpointFile(endpoint);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
