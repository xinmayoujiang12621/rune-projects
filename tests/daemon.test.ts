import assert from "node:assert/strict";
import { spawnSync, spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import test, { after, afterEach, before } from "node:test";
import {
  enableDaemonMode,
  ensureDaemon,
  liveDaemon,
  panelUrl,
  readDaemonRecord,
  runningPanelUrl,
  type DaemonRecord,
} from "../src/node/core/daemon.ts";
import { launchEndpointPath, launchOwner, readLaunchEndpoint, startLaunchServer } from "../src/node/core/launchBridge.ts";
import { daemonLogFile } from "../src/node/core/paths.ts";
import * as projects from "../src/node/core/projects.ts";
import { isPidAlive, loadServiceRuntimeStore } from "../src/node/core/runtimeStore.ts";
import {
  createMicroservice,
  readRecentLogs,
  startMicroservice,
  stopAllServices,
  stopMicroservice,
} from "../src/node/core/services.ts";
import { openDb } from "../src/node/core/store.ts";
import { useIsolatedDataDirs, waitFor, type IsolatedDirs } from "./helpers.ts";

/**
 * 守护进程：面向没有扩展宿主的宿主（Agent 等）。验证端点属主仲裁（不抢占活着的属主、属主死亡后接管）、
 * 面板接口的鉴权与 Host 校验、拉起委托、单实例、空闲退出、MCP 的守护进程模式，
 * 以及按 Agent 的派生方式起 MCP 后宿主被强杀，守护进程与服务仍然存活。
 */

const dist = join(import.meta.dirname, "..", "dist");
// 守护进程与中介的脱离方式按 Windows 的进程语义验证；POSIX 可运行但未做一等测试
const skipOnPosix = process.platform !== "win32";

let dirs: IsolatedDirs;
let fixture = "";
const children: ChildProcess[] = [];

before(async () => {
  dirs = await useIsolatedDataDirs("rp-daemon-");
  process.env.RUNE_PROJECTS_SUPERVISOR_SCRIPT = join(dist, "supervisor.cjs");
  process.env.RUNE_PROJECTS_DAEMON_SCRIPT = join(dist, "daemon.cjs");
  fixture = join(dirs.dataRoot, "idle.cjs");
  writeFileSync(fixture, 'console.log("up");\nsetInterval(() => {}, 1000);\n', "utf-8");
});

after(async () => {
  enableDaemonMode(false);
  await stopAllServices().catch(() => undefined);
  // 经中介脱离出去的守护进程不在 children 里，按登记文件收掉
  const record = readDaemonRecord();
  if (record && isPidAlive(record.pid)) process.kill(record.pid);
  for (const child of children) child.kill();
  delete process.env.RUNE_PROJECTS_SUPERVISOR_SCRIPT;
  delete process.env.RUNE_PROJECTS_DAEMON_SCRIPT;
  // Windows 上 SQLite 句柄不关，临时目录里的 -shm 文件删不掉
  (await openDb()).close();
  await new Promise((resolve) => setTimeout(resolve, 300));
  await dirs.restore();
});

afterEach(async () => {
  // 每个用例从干净状态开始：收掉全部守护进程（含用例中途失败时遗留的）与经中介脱离出去的实例
  enableDaemonMode(false);
  await stopAllServices().catch(() => undefined);
  for (const child of children.splice(0)) child.kill();
  const record = readDaemonRecord();
  if (record && isPidAlive(record.pid)) process.kill(record.pid);
  await waitFor(() => liveDaemon() === null, 10_000, "守护进程全部退出");
});

async function exited(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await waitFor(() => !isPidAlive(child.pid!), 10_000, "子进程退出");
}

function runningPid(serviceId: string): number | null {
  const record = loadServiceRuntimeStore()[serviceId];
  return record && record.pid > 0 && isPidAlive(record.pid) ? record.pid : null;
}

function startDaemon(extraEnv: NodeJS.ProcessEnv = {}): Promise<{ child: ChildProcess; record: DaemonRecord }> {
  const child = spawn(process.execPath, [join(dist, "daemon.cjs")], {
    env: { ...process.env, ...extraEnv },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout!.resume();
  children.push(child);
  let record: DaemonRecord | null = null;
  return waitFor(() => Boolean((record = liveDaemon())), 15_000, "守护进程登记").then(() => ({ child, record: record! }));
}

function auth(record: DaemonRecord): Record<string, string> {
  return { Authorization: `Bearer ${record.token}`, "Content-Type": "application/json" };
}

function callTool(record: DaemonRecord, name: string, args: Record<string, unknown> = {}): Promise<Response> {
  return fetch(`${panelUrl(record)}api/tool`, { method: "POST", headers: auth(record), body: JSON.stringify({ name, args }) });
}

/** node:http 才能伪造 Host 头（fetch 不让改）：模拟 DNS 重绑定后把端点当同源访问。 */
function statusWithHost(port: number, path: string, host: string, headers: Record<string, string> = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      { host: "127.0.0.1", port, path, method: "GET", headers: { Host: host, ...headers } },
      (response) => {
        response.resume();
        response.once("end", () => resolve(response.statusCode ?? 0));
      },
    );
    request.once("error", reject);
    request.end();
  });
}

test("拉起端点：后来者不抢占活着的属主，属主死亡后可接管", { skip: skipOnPosix }, async () => {
  const host = spawn(
    process.execPath,
    ["--experimental-strip-types", join(import.meta.dirname, "fixtures", "launchHost.ts")],
    { env: process.env, stdio: ["ignore", "pipe", "pipe"] },
  );
  children.push(host);
  host.stdout!.resume();
  await waitFor(() => readLaunchEndpoint()?.pid === host.pid, 15_000, "夹具宿主发布端点");

  const server = await startLaunchServer(async () => 1, { owner: "daemon" });
  try {
    assert.equal(await server.claim(), false, "已有活着的属主时不抢占");
    assert.equal(server.claimed(), false);
    assert.equal(launchOwner(), "extension-host");
    assert.equal(readLaunchEndpoint()!.pid, host.pid, "共享文件仍指向活着的扩展宿主");

    host.kill();
    await exited(host);
    assert.equal(await server.claim(), true, "属主死亡后接管");
    assert.equal(launchOwner(), "daemon");
    assert.equal(readLaunchEndpoint()!.owner, "daemon");
  } finally {
    await server.close();
  }
  assert.equal(existsSync(launchEndpointPath()), false, "关闭端点后清理共享文件");
  assert.equal(launchOwner(), "session");
});

test("守护进程：托管面板、接口要令牌、服务委托给它拉起，它死亡后服务仍在", { skip: skipOnPosix }, async () => {
  const { child, record } = await startDaemon();
  const base = panelUrl(record);
  const endpoint = readLaunchEndpoint();
  assert.ok(endpoint);
  assert.equal(endpoint.owner, "daemon");
  assert.equal(endpoint.pid, child.pid);
  assert.equal(launchOwner(), "daemon");
  assert.equal(runningPanelUrl(), base);

  assert.equal(await statusWithHost(record.port, "/", `127.0.0.1:${record.port}`), 200);
  assert.equal(await statusWithHost(record.port, "/", "evil.example"), 403, "非回环 Host 一律拒绝");
  const page = await fetch(base);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-security-policy") ?? "", /connect-src 'self'/);
  const html = await page.text();
  assert.ok(html.includes(`<meta name="rune-panel-token" content="${record.token}"`), "访问令牌随页面下发");

  assert.equal((await fetch(`${base}api/tool`, { method: "POST", body: "{}" })).status, 401, "接口没有令牌不放行");
  const overview = (await (await callTool(record, "panel_overview")).json()) as {
    structuredContent: { launcher: string };
  };
  assert.equal(overview.structuredContent.launcher, "daemon");
  assert.equal((await callTool(record, "no_such_tool")).status, 404);
  const malformed = await fetch(`${base}api/tool`, {
    method: "POST",
    headers: { Authorization: `Bearer ${record.token}` },
    body: "[]",
  });
  assert.equal(malformed.status, 400);
  assert.equal(
    (await fetch(`${base}api/ping`, { method: "POST", headers: auth(record), body: "{}" })).status,
    200,
  );

  const service = await createMicroservice("p1", {
    name: "via-daemon",
    serviceType: "custom",
    startCommand: `node ${fixture}`,
  });
  assert.deepEqual(await startMicroservice("p1", service.id), ["via-daemon"]);
  const pid = runningPid(service.id);
  assert.ok(pid, "运行时记录应指向存活的监督进程");
  await waitFor(async () => (await readRecentLogs(service.id, 50)).includes("up"), 10_000, "服务日志落盘");

  // 守护进程被强杀（来不及清理）：登记与端点按「属主已死」处理，已拉起的服务不受影响
  child.kill();
  await exited(child);
  assert.equal(isPidAlive(pid!), true, "守护进程死亡不影响已拉起的服务");
  assert.equal(liveDaemon(), null);
  assert.equal(launchOwner(), "session");
  assert.equal(runningPanelUrl(), null);
  await stopMicroservice(service.id);
  assert.equal(isPidAlive(pid!), false, "按运行时记录仍可停止服务");
});

test("守护进程单实例：已有活着的实例时，后来者立即退出且不改登记", { skip: skipOnPosix }, async () => {
  const { child, record } = await startDaemon();
  const second = spawn(process.execPath, [join(dist, "daemon.cjs")], { env: process.env, stdio: "ignore" });
  const code = await new Promise<number | null>((resolve) => second.once("exit", resolve));
  assert.equal(code, 0);
  assert.deepEqual(readDaemonRecord(), record, "登记仍指向先来的实例");
  assert.equal(isPidAlive(child.pid!), true);
  child.kill();
  await exited(child);
});

test("守护进程空闲超时后自行退出并清掉登记与端点", { skip: skipOnPosix }, async () => {
  const { child } = await startDaemon({ RUNE_PROJECTS_DAEMON_IDLE_MS: "1200" });
  const exitCode = await new Promise<number | null>((resolve) => child.once("exit", resolve));
  assert.equal(exitCode, 0);
  assert.equal(readDaemonRecord(), null, "登记已清理");
  assert.equal(readLaunchEndpoint(), null, "端点已清理");
  assert.equal(existsSync(launchEndpointPath()), false);
  assert.match(readFileSync(daemonLogFile(), "utf-8"), /stopped \(idle\)/);
});

test("守护进程模式：没有拉起端点时自动拉起守护进程，服务经它托管", { skip: skipOnPosix }, async () => {
  enableDaemonMode();
  assert.equal(liveDaemon(), null);
  assert.equal(launchOwner(), "session");
  const service = await createMicroservice("p1", {
    name: "auto-daemon",
    serviceType: "custom",
    startCommand: `node ${fixture}`,
  });
  assert.deepEqual(await startMicroservice("p1", service.id), ["auto-daemon"]);

  const record = liveDaemon();
  assert.ok(record, "守护进程应已被自动拉起");
  assert.notEqual(record.pid, process.pid, "守护进程脱离本进程");
  assert.equal(launchOwner(), "daemon");
  assert.equal(readLaunchEndpoint()!.pid, record.pid);
  assert.equal((await ensureDaemon()).pid, record.pid, "再次需要时复用同一实例");
  const pid = runningPid(service.id);
  assert.ok(pid);
  await waitFor(async () => (await readRecentLogs(service.id, 50)).includes("up"), 10_000, "服务日志落盘");
  await stopMicroservice(service.id);
  assert.equal(isPidAlive(pid!), false);
  enableDaemonMode(false);
});

test("Agent 式宿主：白名单环境下 MCP 照常工作，宿主被强杀后守护进程与服务都还在", { skip: skipOnPosix }, async () => {
  // ComSpec 是系统环境变量（在注册表里），但不在 Agent 的白名单里：服务进程能拿到它，说明守护进程补全了用户环境
  const probe = join(dirs.dataRoot, "env-probe.cjs");
  writeFileSync(probe, 'console.log("comspec:" + (process.env.ComSpec ? "defined" : "missing"));\nsetInterval(() => {}, 1000);\n', "utf-8");
  const project = await projects.createProject({ name: "agent-like" });
  const service = await createMicroservice(project.id, { name: "via-agent", serviceType: "custom", startCommand: `node ${probe}` });

  // 模拟 Agent：只给白名单环境、普通 spawn 派生 MCP；它启动服务后常驻，等着被强杀（相当于 Agent 被直接关掉）
  const client = spawn(
    process.execPath,
    [
      "--experimental-strip-types",
      join(import.meta.dirname, "fixtures", "agentClient.ts"),
      join(dist, "mcp.cjs"),
      project.id,
      service.name,
    ],
    { env: process.env, stdio: ["ignore", "pipe", "pipe"] },
  );
  children.push(client);
  let stdout = "";
  client.stdout!.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf-8");
  });
  client.stderr!.resume();
  await waitFor(() => stdout.includes("\n"), 30_000, "模拟宿主经 MCP 启动服务");
  assert.match(stdout, /^started:/);

  const record = liveDaemon();
  assert.ok(record, "MCP 在守护进程模式下自己拉起了守护进程");
  assert.notEqual(record.pid, client.pid);
  assert.equal(launchOwner(), "daemon");
  const pid = runningPid(service.id);
  assert.ok(pid);
  await waitFor(async () => (await readRecentLogs(service.id, 50)).includes("comspec:"), 10_000, "服务日志落盘");
  assert.match(await readRecentLogs(service.id, 50), /comspec:defined/, "服务进程拿到完整环境");

  client.kill();
  await exited(client);
  assert.equal(isPidAlive(record.pid), true, "宿主死亡不影响守护进程");
  assert.equal(isPidAlive(pid!), true, "宿主死亡不影响服务");
  assert.deepEqual(liveDaemon(), record);
  await stopMicroservice(service.id);
  assert.equal(isPidAlive(pid!), false);
});

/* ---------------- MCP 的守护进程模式 ---------------- */

interface RpcResponse {
  result?: { instructions?: string; tools?: Array<{ name: string }>; structuredContent?: Record<string, unknown> };
  error?: { message: string };
}

function mcp(args: string[], cwd = dist): Promise<{ child: ChildProcessWithoutNullStreams; call(method: string, params?: object): Promise<RpcResponse>; close(): Promise<void> }> {
  const child = spawn(process.execPath, args, { cwd, env: process.env });
  child.stderr.resume();
  const pending = new Map<number, (response: RpcResponse) => void>();
  let nextId = 1;
  let buffer = "";
  child.stdout.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf-8");
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const message = JSON.parse(buffer.slice(0, newline)) as RpcResponse & { id?: number };
      buffer = buffer.slice(newline + 1);
      const resolver = pending.get(message.id!);
      if (resolver) {
        pending.delete(message.id!);
        resolver(message);
      }
      newline = buffer.indexOf("\n");
    }
  });
  return new Promise((resolve, reject) => {
    child.once("spawn", () =>
      resolve({
        child,
        call(method, params) {
          const id = nextId++;
          return new Promise((done) => {
            pending.set(id, done);
            child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
          });
        },
        async close() {
          child.stdin.end();
          await new Promise((done) => child.once("exit", done));
        },
      }),
    );
    child.once("error", reject);
  });
}

test("标准 MCP 提供 open_panel 和守护进程状态", async () => {
  const record = await ensureDaemon();
  const daemon = await mcp(["mcp.cjs"]);
  try {
    const init = (await daemon.call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } }))
      .result!;
    assert.match(init.instructions!, /守护进程/);
    assert.match(init.instructions!, /open_panel/);
    const names = (await daemon.call("tools/list")).result!.tools!.map((tool) => tool.name);
    assert.ok(names.includes("open_panel"));
    assert.equal(new Set(names).size, names.length, "工具名唯一");
    const status = (await daemon.call("tools/call", { name: "status", arguments: {} })).result!.structuredContent!;
    assert.equal(status.panelUrl, panelUrl(record));
    assert.equal(status.launcher, "daemon");
  } finally {
    await daemon.close();
  }
});

function cli(...args: string[]): string {
  const result = spawnSync(process.execPath, [join(dist, "cli.cjs"), ...args], { encoding: "utf8", timeout: 20000 });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

test("独立命令行拒绝未指定项目的停止操作", () => {
  for (const args of [["stop"], ["stop", " "], ["stop", "--all"]]) {
    const result = spawnSync(process.execPath, [join(dist, "cli.cjs"), ...args], { encoding: "utf8" });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /命令或参数有误/);
  }
});

test("rune mcp与独立命令行共享项目、服务和守护进程", { skip: skipOnPosix }, async () => {
  const client = await mcp([join(dist, "cli.cjs"), "mcp"], dirs.dataRoot);
  try {
    const project = await projects.createProject({ name: "cli demo" });
    const service = await createMicroservice(project.id, {
      name: "via-cli", serviceType: "custom", startCommand: 'node "' + fixture + '"',
    });
    assert.ok(JSON.parse(cli("projects")).projects.some((item: { id: string }) => item.id === project.id));
    assert.deepEqual(JSON.parse(cli("start", project.name)).started, [service.name]);
    const status = JSON.parse(cli("status"));
    assert.equal(status.launcher, "daemon");
    assert.equal(status.panelUrl, runningPanelUrl());
    assert.equal((await client.call("tools/list")).result!.tools!.length, 46);
    const state = await client.call("tools/call", { name: "service_statuses", arguments: { project: project.id } });
    assert.equal(state.result!.structuredContent!.running, 1);
    await waitFor(async () => (await readRecentLogs(service.id, 10)).includes("up"), 5000, "独立服务输出日志");
    assert.match(cli("logs", service.name, project.name), /up/);
    cli("stop", project.id, service.name);
    assert.equal(JSON.parse(cli("status", project.name)).running, 0);
    cli("start", project.id, service.id);
    assert.equal(JSON.parse(cli("stop", project.name)).stopped.length, 1);
  } finally {
    await client.close();
  }
});

test("Windows Job 关闭回收 MCP 后，独立启动的守护进程和服务仍可用", { skip: skipOnPosix }, async () => {
  const daemon = await ensureDaemon();
  const project = await projects.createProject({ name: "job-test" });
  const service = await createMicroservice(project.id, {
    name: "job-service", serviceType: "custom", startCommand: 'node "' + fixture + '"',
  });
  const host = spawn("powershell.exe", [
    "-NoProfile", "-NonInteractive", "-File", join(import.meta.dirname, "fixtures", "jobHost.ps1"),
    process.execPath, join(dist, "mcp.cjs"), project.id, service.name,
  ], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  children.push(host);
  let output = "";
  host.stdout.on("data", (part: Buffer) => { output += part.toString("utf8"); });
  host.stderr.resume();
  await waitFor(() => output.includes("\n") || host.exitCode !== null, 30000, "受 Job 管理的 MCP 启动服务");
  assert.match(output, /^started:/);
  const { mcpPid } = JSON.parse(output.slice("started:".length));
  assert.ok(isPidAlive(mcpPid));
  const pid = runningPid(service.id);
  assert.ok(pid);
  host.kill();
  await exited(host);
  await waitFor(() => !isPidAlive(mcpPid), 10000, "Job 关闭时回收 MCP");
  assert.equal(liveDaemon()?.pid, daemon.pid);
  assert.equal(runningPid(service.id), pid);
  assert.equal(JSON.parse(cli("status", project.id)).running, 1);
  cli("stop", project.id);
  assert.equal(isPidAlive(pid), false);
});
