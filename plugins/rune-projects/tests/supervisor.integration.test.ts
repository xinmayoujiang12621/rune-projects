import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { isPidAlive, loadServiceRuntimeStore } from "../src/node/core/runtimeStore.ts";
import { readServiceExitState, serviceLogPath } from "../src/node/core/serviceLogs.ts";
import {
  createMicroservice,
  getStatuses,
  readRecentLogs,
  startAllServices,
  startMicroservice,
  stopAllServices,
  stopMicroservice,
  updateMicroservice,
} from "../src/node/core/services.ts";
import { useIsolatedDataDirs, waitFor, type IsolatedDirs } from "./helpers.ts";

/**
 * 监督进程全链路集成测试：在临时数据目录里真实拉起/停止服务进程，
 * 覆盖日志落盘、进程树清理、自然退出回收、依赖拓扑、端口占用与重复启动。
 * 每个用例使用独立的项目 id，互不干扰。
 */

let dirs: IsolatedDirs;
let fixturesDir: string;
const extraChildren: ChildProcess[] = [];

before(async () => {
  dirs = await useIsolatedDataDirs("rp-supervisor-");
  process.env.RUNE_PROJECTS_SUPERVISOR_SCRIPT = join(import.meta.dirname, "..", "dist", "supervisor.cjs");
  fixturesDir = join(dirs.dataRoot, "fixtures");
  mkdirSync(fixturesDir, { recursive: true });
});

after(async () => {
  await stopAllServices().catch(() => undefined);
  for (const child of extraChildren) child.kill();
  delete process.env.RUNE_PROJECTS_SUPERVISOR_SCRIPT;
  await new Promise((resolve) => setTimeout(resolve, 300));
  await dirs.restore();
});

function fixture(name: string, source: string): string {
  const path = join(fixturesDir, name);
  writeFileSync(path, source, "utf-8");
  return path;
}

const IDLE = 'console.log("up");\nsetInterval(() => {}, 1000);\n';

function runningPid(serviceId: string): number | null {
  const record = loadServiceRuntimeStore()[serviceId];
  return record && record.pid > 0 && isPidAlive(record.pid) ? record.pid : null;
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

function portServing(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ port, host: "127.0.0.1" });
    const done = (serving: boolean) => {
      socket.destroy();
      resolve(serving);
    };
    socket.setTimeout(500, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

test("启动 → 运行（日志逐行打时间戳落盘）→ 停止（整棵进程树退出）", async () => {
  const project = "p-tree";
  const script = fixture(
    "tree.cjs",
    [
      'const { spawn } = require("node:child_process");',
      'console.log("hello from service");',
      'console.error("warn on stderr");',
      'const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });',
      'console.log("GRANDCHILD:" + child.pid);',
      'setInterval(() => console.log("tick"), 200);',
    ].join("\n"),
  );
  const service = await createMicroservice(project, {
    name: "tree",
    serviceType: "custom",
    startCommand: `node ${script}`,
    port: 0,
  });

  assert.deepEqual(await startMicroservice(project, service.id), ["tree"]);
  const pid = runningPid(service.id);
  assert.ok(pid, "运行时记录应指向存活的监督进程");
  // 记录里的属主即监督进程自身：只要服务在跑，Rune 客户端的孤儿回收就不会误杀
  assert.equal(loadServiceRuntimeStore()[service.id]?.ownerPid, pid);

  await waitFor(async () => (await readRecentLogs(service.id, 200)).includes("GRANDCHILD:"), 10_000, "服务日志落盘");
  const log = await readRecentLogs(service.id, 200);
  assert.match(log, /^\[\d{2}:\d{2}:\d{2}\] ===== 服务启动 \(PID: \d+\) =====$/m);
  assert.match(log, /^\[\d{2}:\d{2}:\d{2}\] hello from service$/m);
  assert.match(log, /^\[\d{2}:\d{2}:\d{2}\] warn on stderr$/m);
  const grandchildPid = Number(/GRANDCHILD:(\d+)/.exec(log)?.[1]);
  assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0);
  await waitFor(() => isPidAlive(grandchildPid), 5_000, "孙进程启动");

  const status = (await getStatuses(project)).find((item) => item.id === service.id);
  assert.equal(status?.status, "running");
  assert.equal(status?.owner, "plugin");
  assert.equal(status?.pid, pid);

  await stopMicroservice(service.id);
  assert.equal(loadServiceRuntimeStore()[service.id], undefined, "停止后运行时记录应清除");
  assert.equal(isPidAlive(pid!), false, "监督进程应退出");
  assert.equal(isPidAlive(grandchildPid), false, "孙进程应随进程树一并退出（孤儿服务根因回归）");
  assert.match(await readRecentLogs(service.id, 50), /===== 服务停止 =====/);
  assert.equal((await getStatuses(project)).find((item) => item.id === service.id)?.status, "stopped");
});

test("服务自行退出：运行时记录回收，日志写退出标记并记录退出码", async () => {
  const project = "p-exit";
  const script = fixture(
    "exit.cjs",
    ['console.log("bye");', "setTimeout(() => process.exit(3), 300);"].join("\n"),
  );
  const service = await createMicroservice(project, {
    name: "exit3",
    serviceType: "custom",
    startCommand: `node ${script}`,
  });
  await startMicroservice(project, service.id);

  await waitFor(() => loadServiceRuntimeStore()[service.id] === undefined, 10_000, "退出后记录回收");
  await waitFor(async () => /进程已退出 \(code: 3\)/.test(await readRecentLogs(service.id, 50)), 5_000, "退出标记落盘");
  assert.deepEqual(readServiceExitState(serviceLogPath(service.id))?.lastExitCode, 3);
  const status = (await getStatuses(project)).find((item) => item.id === service.id);
  assert.equal(status?.status, "stopped");
  assert.equal(status?.lastExitCode, 3);
  assert.equal(status?.owner, undefined);
});

test("依赖拓扑：启动依赖方时先拉起被依赖方；已在运行的被跳过；stopAllServices 全停", async () => {
  const project = "p-topo";
  const script = fixture("idle.cjs", IDLE);
  const upstream = await createMicroservice(project, {
    name: "upstream",
    serviceType: "custom",
    startCommand: `node ${script}`,
  });
  const downstream = await createMicroservice(project, {
    name: "downstream",
    serviceType: "custom",
    startCommand: `node ${script}`,
    dependsOn: [upstream.id],
  });

  assert.deepEqual(await startMicroservice(project, downstream.id), ["upstream", "downstream"]);
  const upstreamPid = runningPid(upstream.id);
  assert.ok(upstreamPid);
  assert.ok(runningPid(downstream.id));

  // 再次启动：两者都已在运行，静默跳过且原进程不变
  assert.deepEqual(await startMicroservice(project, downstream.id), []);
  assert.equal(runningPid(upstream.id), upstreamPid);
  assert.deepEqual(await startAllServices(project), { started: [], failed: [] });

  const stopped = await stopAllServices(project);
  assert.equal(stopped.length, 2);
  assert.deepEqual(loadServiceRuntimeStore(), {});
  assert.equal(isPidAlive(upstreamPid!), false);
});

test("依赖缺失或循环依赖在启动前报错，不留下占位记录", async () => {
  const project = "p-topo-errors";
  const script = fixture("idle2.cjs", IDLE);
  const a = await createMicroservice(project, {
    name: "a",
    serviceType: "custom",
    startCommand: `node ${script}`,
  });
  const b = await createMicroservice(project, {
    name: "b",
    serviceType: "custom",
    startCommand: `node ${script}`,
    dependsOn: [a.id],
  });
  // 改写 a 的依赖形成环：a → b → a
  await updateMicroservice(project, a.id, { name: "a", dependsOn: [b.id] });
  await assert.rejects(() => startMicroservice(project, b.id), /服务依赖存在循环/);

  const orphan = await createMicroservice(project, {
    name: "orphan",
    serviceType: "custom",
    startCommand: `node ${script}`,
    dependsOn: ["missing-dependency"],
  });
  await assert.rejects(() => startMicroservice(project, orphan.id), /依赖的服务不存在: missing-dependency/);
  assert.deepEqual(loadServiceRuntimeStore(), {});
});

test("端口占用：非 force 拒绝并指明占用者；force 结束占用进程后接管", async () => {
  const project = "p-port";
  const port = await freePort();
  const listener = spawn(
    process.execPath,
    ["-e", `require("node:net").createServer().listen(${port}, "127.0.0.1")`],
    { stdio: "ignore", windowsHide: true },
  );
  extraChildren.push(listener);
  await waitFor(() => portServing(port), 5_000, "占用端口的监听进程就绪");

  const script = fixture("port.cjs", IDLE);
  const service = await createMicroservice(project, {
    name: "needs-port",
    serviceType: "custom",
    startCommand: `node ${script}`,
    port,
  });

  await assert.rejects(
    () => startMicroservice(project, service.id, false),
    (cause: unknown) => /PORT_BUSY::/.test(String(cause)) && /被占用，已取消启动/.test(String(cause)),
  );
  assert.equal(loadServiceRuntimeStore()[service.id], undefined, "启动失败后不留下占位记录");
  assert.ok(isPidAlive(listener.pid!), "非 force 启动不得动占用者");

  assert.deepEqual(await startMicroservice(project, service.id, true), ["needs-port"]);
  try {
    assert.ok(runningPid(service.id));
    await waitFor(() => !isPidAlive(listener.pid!), 5_000, "占用端口的进程被结束");
  } finally {
    await stopMicroservice(service.id);
  }
});

test("启动命令非法时快速失败并清理占位记录", async () => {
  const project = "p-invalid";
  const missingVenv = await createMicroservice(project, {
    name: "no-venv",
    serviceType: "fastapi",
    venvPath: "",
  });
  const noCommand = await createMicroservice(project, { name: "no-command", serviceType: "custom" });
  const missingScript = await createMicroservice(project, {
    name: "missing-script",
    serviceType: "custom",
    startCommand: "node Z:\\definitely\\missing\\script.cjs",
  });
  await assert.rejects(() => startMicroservice(project, missingVenv.id), /缺少 venv 路径/);
  await assert.rejects(() => startMicroservice(project, noCommand.id), /缺少启动命令/);
  for (const service of [missingVenv, noCommand, missingScript]) {
    assert.equal(loadServiceRuntimeStore()[service.id], undefined);
  }

  // 脚本不存在时进程会立刻退出：记录由监督进程回收，日志留下退出标记
  await startMicroservice(project, missingScript.id);
  await waitFor(() => loadServiceRuntimeStore()[missingScript.id] === undefined, 10_000, "启动即退出的服务记录回收");
  assert.match(await readRecentLogs(missingScript.id, 50), /===== 进程已退出 \(code: [1-9]\d*\) =====$/);
});

test("启动命令带双引号（路径含空格、带引号的参数）在 Windows 下按原样执行", { skip: process.platform !== "win32" }, async () => {
  const project = "p-quotes";
  const script = fixture(
    "quoted script.cjs",
    'console.log("ARGS:" + JSON.stringify(process.argv.slice(2)));\nsetInterval(() => {}, 1000);\n',
  );
  const service = await createMicroservice(project, {
    name: "quoted",
    serviceType: "custom",
    startCommand: `node "${script}" "a b" c`,
    port: 0,
  });

  await startMicroservice(project, service.id);
  await waitFor(async () => (await readRecentLogs(service.id, 50)).includes("ARGS:"), 10_000, "带引号命令的输出落盘");
  assert.match(await readRecentLogs(service.id, 50), /ARGS:\["a b","c"\]/);
  await stopMicroservice(service.id);
});
