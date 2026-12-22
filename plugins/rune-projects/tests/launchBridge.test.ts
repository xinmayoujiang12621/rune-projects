import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import test, { after, before } from "node:test";
import { launchEndpointPath, launchOwner, readLaunchEndpoint, requestRemoteLaunch, startLaunchServer } from "../src/node/core/launchBridge.ts";
import { isPidAlive, loadServiceRuntimeStore } from "../src/node/core/runtimeStore.ts";
import {
  createMicroservice,
  readRecentLogs,
  startMicroservice,
  stopMicroservice,
  type SupervisorConfig,
} from "../src/node/core/services.ts";
import { useIsolatedDataDirs, waitFor, type IsolatedDirs } from "./helpers.ts";

function runningPid(serviceId: string): number | null {
  const record = loadServiceRuntimeStore()[serviceId];
  return record && record.pid > 0 && isPidAlive(record.pid) ? record.pid : null;
}

/**
 * 拉起桥接：会话级 MCP 进程处于 KILL_ON_JOB_CLOSE 的 Job 内，必须把拉起监督进程
 * 委托给扩展宿主。这里用子进程扮演扩展宿主，验证委托、鉴权与宿主死亡后服务仍存活。
 */

let dirs: IsolatedDirs;
let fixturesDir: string;
const children: ChildProcess[] = [];

before(async () => {
  dirs = await useIsolatedDataDirs("rp-launch-bridge-");
  process.env.RUNE_PROJECTS_SUPERVISOR_SCRIPT = join(import.meta.dirname, "..", "dist", "supervisor.cjs");
  fixturesDir = join(dirs.dataRoot, "fixtures");
  await mkdir(fixturesDir, { recursive: true });
});

after(async () => {
  for (const child of children) child.kill();
  delete process.env.RUNE_PROJECTS_SUPERVISOR_SCRIPT;
  await new Promise((resolve) => setTimeout(resolve, 300));
  await dirs.restore();
});

function sampleConfig(): SupervisorConfig {
  return {
    command: { file: "node", args: ["-v"], env: {} },
    serviceId: "svc-sample",
    projectId: "p1",
    logFile: join(dirs.dataRoot, "service-logs", "svc-sample.log"),
    runtimeFile: join(dirs.dataRoot, "services-runtime.json"),
  };
}

test("端点在世时 launchOwner 为 extension-host，否则为 session", async () => {
  assert.equal(readLaunchEndpoint(), null);
  assert.equal(launchOwner(), "session");
  const server = await startLaunchServer(async () => 1, { owner: "extension-host" });
  try {
    const endpoint = readLaunchEndpoint();
    assert.ok(endpoint);
    assert.equal(endpoint.pid, process.pid);
    assert.equal(endpoint.port, server.endpoint.port);
    assert.equal(launchOwner(), "extension-host");
  } finally {
    await server.close();
  }
  assert.equal(existsSync(launchEndpointPath()), false, "关闭端点后清理共享文件");
  assert.equal(launchOwner(), "session");
});

test("委托拉起：令牌正确才放行，配置原样送达扩展宿主", async () => {
  let received: SupervisorConfig | null = null;
  const server = await startLaunchServer(async (config) => {
    received = config;
    return 4242;
  }, { owner: "extension-host" });
  try {
    const endpoint = readLaunchEndpoint()!;
    const config = sampleConfig();
    assert.equal(await requestRemoteLaunch(config, endpoint), 4242);
    assert.deepEqual(received, config);

    await assert.rejects(
      () => requestRemoteLaunch(config, { ...endpoint, token: "wrong-token-wrong-token-wrong" }),
      /unauthorized/,
    );
    const response = await fetch(`http://127.0.0.1:${endpoint.port}/launch`);
    assert.equal(response.status, 404);
  } finally {
    await server.close();
  }
});

test("扩展宿主拉起失败时把错误原因带回调用方", async () => {
  const server = await startLaunchServer(async () => {
    throw new Error("监督进程脚本缺失");
  }, { owner: "extension-host" });
  try {
    await assert.rejects(() => requestRemoteLaunch(sampleConfig(), readLaunchEndpoint()!), /监督进程脚本缺失/);
  } finally {
    await server.close();
  }
});

test("端点在另一个进程时，launchServiceSupervisor 委托过去；宿主死后服务仍存活", { skip: process.platform !== "win32" }, async () => {
  const script = join(fixturesDir, "idle.cjs");
  writeFileSync(script, 'console.log("up");\nsetInterval(() => {}, 1000);\n', "utf-8");

  const host = spawn(
    process.execPath,
    ["--experimental-strip-types", join(import.meta.dirname, "fixtures", "launchHost.ts")],
    { env: process.env, stdio: ["ignore", "pipe", "pipe"] },
  );
  children.push(host);
  let stdout = "";
  let stderr = "";
  host.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf-8");
  });
  host.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf-8");
  });
  await waitFor(() => stdout.includes("\n"), 15_000, "夹具宿主输出端点信息");
  const endpoint = readLaunchEndpoint();
  assert.ok(endpoint);
  assert.equal(endpoint.pid, host.pid, "端点属主是扩展宿主进程，而不是调用方自己");
  assert.equal(launchOwner(), "extension-host");

  const service = await createMicroservice("p1", {
    name: "delegated",
    serviceType: "custom",
    startCommand: `node ${script}`,
  });
  // 走真实启动路径：本进程相当于「处于 Job 内的 MCP 进程」，拉起被委托给宿主
  assert.deepEqual(await startMicroservice("p1", service.id), ["delegated"]);
  const pid = runningPid(service.id);
  try {
    await waitFor(() => stderr.includes("launched:"), 5_000, "扩展宿主收到拉起请求");
    assert.ok(pid, "运行时记录应指向存活的监督进程");
    assert.equal(loadServiceRuntimeStore()[service.id]?.ownerPid, pid);
    await waitFor(async () => (await readRecentLogs(service.id, 50)).includes("up"), 10_000, "服务日志落盘");
  } finally {
    // 模拟扩展宿主退出：它拉起的监督进程不在任何 kill-on-close 的 Job 里，应继续存活
    host.kill();
    await waitFor(() => !isPidAlive(host.pid!), 5_000, "夹具宿主退出");
    assert.equal(isPidAlive(pid!), true, "扩展宿主退出不影响已拉起的服务");
    await stopMicroservice(service.id);
    assert.equal(isPidAlive(pid!), false, "按运行时记录仍可停止服务");
    assert.equal(loadServiceRuntimeStore()[service.id], undefined);
  }
});

test("损坏或字段非法的端点文件按无端点处理", async () => {
  const file = launchEndpointPath();
  await mkdir(dirname(file), { recursive: true });
  writeFileSync(file, "{broken", "utf-8");
  assert.equal(readLaunchEndpoint(), null);
  writeFileSync(file, JSON.stringify({ pid: "x", port: 1, token: "short" }), "utf-8");
  assert.equal(readLaunchEndpoint(), null);
  rmSync(file);
});
