import { spawn } from "node:child_process";
import { join } from "node:path";

/**
 * 测试夹具：模拟 Cursor 派生 stdio MCP 服务器的方式——环境变量只给白名单 + 配置里显式写出的键、普通 spawn
 * （无 detached、无 Job Object）、stdin/stdout 走 JSON-RPC。握手后启动指定服务，把监督进程 pid 报到 stdout，
 * 然后常驻等着被强杀（相当于 Cursor 被用户直接关掉）。
 */

// 与 Cursor 的 StdioClientTransport 一致（MCP SDK getDefaultEnvironment 的 Windows 白名单）
const WHITELIST = [
  "APPDATA",
  "HOMEDRIVE",
  "HOMEPATH",
  "LOCALAPPDATA",
  "PATH",
  "PROCESSOR_ARCHITECTURE",
  "SYSTEMDRIVE",
  "SYSTEMROOT",
  "TEMP",
  "USERNAME",
  "USERPROFILE",
  "PROGRAMFILES",
];

// 测试专用的键经「配置里的 env」传入（真实 Cursor 插件配置里不设这些）
const CONFIGURED = ["RUNE_PROJECTS_DATA_DIR", "RUNE_PROJECTS_DAEMON_SCRIPT", "RUNE_PROJECTS_SUPERVISOR_SCRIPT"];

const [, , mcpScript, projectId, serviceName] = process.argv;
if (!mcpScript || !projectId || !serviceName) {
  process.stderr.write("usage: cursorLikeClient.ts <mcp.cjs> <projectId> <serviceName>\n");
  process.exit(2);
}

const env: NodeJS.ProcessEnv = {};
for (const name of WHITELIST) {
  const value = process.env[name];
  if (value !== undefined) env[name] = value;
}
for (const name of CONFIGURED) {
  const value = process.env[name];
  if (value !== undefined) env[name] = value;
}

const child = spawn(process.execPath, [join(mcpScript), "--daemon"], {
  env,
  stdio: ["pipe", "pipe", "pipe"],
  shell: false,
  windowsHide: true,
});
child.stderr!.resume();

let nextId = 1;
const pending = new Map<number, (value: { result?: { structuredContent?: unknown }; error?: { message: string } }) => void>();
let buffer = "";
child.stdout!.on("data", (chunk: Buffer) => {
  buffer += chunk.toString("utf-8");
  let newline = buffer.indexOf("\n");
  while (newline >= 0) {
    const message = JSON.parse(buffer.slice(0, newline)) as { id?: number } & {
      result?: { structuredContent?: unknown };
      error?: { message: string };
    };
    buffer = buffer.slice(newline + 1);
    const resolver = pending.get(message.id!);
    if (resolver) {
      pending.delete(message.id!);
      resolver(message);
    }
    newline = buffer.indexOf("\n");
  }
});

function call(method: string, params: object): Promise<{ result?: { structuredContent?: unknown }; error?: { message: string } }> {
  const id = nextId++;
  return new Promise((resolve) => {
    pending.set(id, resolve);
    child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
}

const started = await call("tools/call", { name: "start_service", arguments: { project: projectId, service: serviceName } });
const output = started.result?.structuredContent as { started?: string[]; failed?: unknown[] } | undefined;
if (started.error || !output?.started?.length) {
  process.stdout.write(`failed:${JSON.stringify(started)}\n`);
  process.exit(1);
}
process.stdout.write(`started:${JSON.stringify(output)}\n`);
setInterval(() => {}, 1000);
