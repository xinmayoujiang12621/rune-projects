import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { daemonEnabled, enableDaemonMode } from "../core/daemon.ts";
import { distDir } from "../core/paths.ts";
import type { TextResult } from "./args.ts";
import { daemonTools, tools as coreTools } from "./tools.ts";

/**
 * MCP stdio 服务器入口（零依赖，手写 JSON-RPC 2.0）。
 * stdout 是协议通道，任何日志都必须走 stderr。
 * 以 `--daemon` 启动时进入守护进程模式（Cursor 等没有扩展宿主与侧边面板的宿主）：
 * 拉起服务走守护进程、额外暴露 open_panel。
 */

const SUPPORTED_PROTOCOL_VERSIONS = new Set(["2025-06-18", "2025-03-26", "2024-11-05"]);
const LATEST_PROTOCOL_VERSION = "2025-06-18";
const SERVER_NAME = "rune-projects";
const DAEMON_FLAG = "--daemon";

if (process.argv.includes(DAEMON_FLAG)) enableDaemonMode();

const tools = daemonEnabled() ? [...coreTools, ...daemonTools] : coreTools;

const INSTRUCTIONS = [
  "本服务在本地托管你的项目与微服务：登记、按依赖拓扑启停、状态与日志一体化，长驻进程由脱离会话的监督进程托管；并通过本机 GitHub CLI 提供部署运维（分支合并、Actions、环境配置）。",
  "约定：",
  "1. project / service / group 参数可填 id 或名称（名称重名时会要求改用 id）。",
  "2. 启动前先用 list_services / service_statuses 确认现状；已在运行的服务会被跳过。",
  ...(daemonEnabled()
    ? [
        "3. 服务由脱离会话的监督进程托管：由本机守护进程拉起，关闭宿主（如 Cursor）后仍继续运行，任务结束后不会自动停止，用完请 stop_service。status 的 launcher 字段标明当前由谁托管（daemon = 守护进程）。",
        "4. 没有侧边面板：用户想在图形界面里看项目、启停服务或做部署运维时，调用 open_panel 在默认浏览器打开面板，并把返回的地址告诉用户。",
        "5. 长驻服务应先 register_service 登记再 start_service，不要用裸命令后台拉起。",
        "6. 部署运维工具（deploy_*）操作服务组绑定的 GitHub 仓库：合并、建分支、触发、取消、重跑、改环境配置默认只预演，先把返回的计划讲给用户、得到确认后再传 confirm=true；合并到部署分支就是上生产。",
      ]
    : [
        "3. 服务由脱离会话的监督进程托管：ZCode 桌面端在运行时经扩展宿主拉起，可跨会话持久运行，任务结束后不会自动停止，用完请 stop_service；纯 CLI 会话（桌面端未运行）启动的服务随会话结束被回收。status 的 launcher 字段标明当前是哪种。",
        "4. 长驻服务应先 register_service 登记再 start_service，不要用裸命令后台拉起。",
        "5. 部署运维工具（deploy_*）操作服务组绑定的 GitHub 仓库：合并、建分支、触发、取消、重跑、改环境配置默认只预演，先把返回的计划讲给用户、得到确认后再传 confirm=true；合并到部署分支就是上生产。",
      ]),
].join("\n");

interface RpcRequest {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
}

function serverVersion(): string {
  try {
    const manifestPath = join(distDir(), "..", ".zcode-plugin", "plugin.json");
    const parsed = JSON.parse(readFileSync(manifestPath, "utf-8")) as { version?: unknown };
    return typeof parsed.version === "string" ? parsed.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

const SERVER_VERSION = serverVersion();

function log(message: string): void {
  process.stderr.write(`[mcp] ${message}\n`);
}

function send(message: unknown): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function result(id: unknown, value: unknown): unknown {
  return { jsonrpc: "2.0", id, result: value };
}

function error(id: unknown, code: number, message: string): unknown {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function isTextResult(value: unknown): value is TextResult {
  return typeof value === "object" && value !== null && (value as { kind?: unknown }).kind === "text";
}

async function dispatch(request: RpcRequest): Promise<unknown> {
  const id = request.id;
  if (typeof request.method !== "string") return null;
  const method = request.method;
  const params = (request.params ?? {}) as Record<string, unknown>;

  if (id === undefined) return null; // notification
  if (method === "initialize") {
    const requested = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
    return result(id, {
      protocolVersion: SUPPORTED_PROTOCOL_VERSIONS.has(requested) ? requested : LATEST_PROTOCOL_VERSION,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
      instructions: INSTRUCTIONS,
    });
  }
  if (method === "ping") return result(id, {});
  if (method === "tools/list") {
    return result(id, {
      tools: tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
      })),
    });
  }
  if (method === "tools/call") {
    const name = params.name;
    if (typeof name !== "string") return error(id, -32602, "tools/call 缺少 name");
    const tool = tools.find((item) => item.name === name);
    if (!tool) return error(id, -32602, `未知工具: ${name}`);
    const args = (params.arguments ?? {}) as Record<string, unknown>;
    try {
      const output = await tool.handler(args);
      if (isTextResult(output)) {
        return result(id, { content: [{ type: "text", text: output.text }] });
      }
      return result(id, {
        content: [{ type: "text", text: JSON.stringify(output, null, 2) }],
        structuredContent: output,
      });
    } catch (cause) {
      return result(id, {
        content: [{ type: "text", text: cause instanceof Error ? cause.message : String(cause) }],
        isError: true,
      });
    }
  }
  return error(id, -32601, `Method not found: ${method}`);
}

async function processMessage(raw: string): Promise<void> {
  let message: unknown;
  try {
    message = JSON.parse(raw);
  } catch {
    send(error(null, -32700, "Parse error"));
    return;
  }
  try {
    if (Array.isArray(message)) {
      const responses = (await Promise.all(message.map((item) => dispatch(item as RpcRequest)))).filter(
        (item) => item !== null,
      );
      if (responses.length > 0) send(responses);
      return;
    }
    const response = await dispatch(message as RpcRequest);
    if (response !== null) send(response);
  } catch (cause) {
    send(error(null, -32603, cause instanceof Error ? cause.message : String(cause)));
  }
}

export async function runStdioServer(): Promise<void> {
  process.on("unhandledRejection", (cause) => {
    log(`unhandled rejection: ${cause instanceof Error ? cause.stack ?? cause.message : String(cause)}`);
  });
  const reader = createInterface({ input: process.stdin, crlfDelay: Infinity });
  // 按到达顺序串行处理：客户端可能在等待响应前连发有依赖的调用（建项目 → 登记服务），
  // 并行执行会让后到的调用读到尚未落盘的前序结果。
  let queue: Promise<void> = Promise.resolve();
  try {
    for await (const line of reader) {
      if (line.trim().length === 0) continue;
      queue = queue.then(() => processMessage(line));
    }
    await queue;
  } finally {
    process.exit(0);
  }
}

void runStdioServer();
