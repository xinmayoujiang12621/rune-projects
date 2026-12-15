import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { useIsolatedDataDirs, type IsolatedDirs } from "./helpers.ts";

/**
 * MCP stdio 协议测试：直接拉起构建产物 dist/mcp.cjs（与 ZCode 实际加载方式一致），
 * 验证握手、工具表、请求串行化、env 打码与错误码。
 */

interface RpcResponse {
  id?: number | string | null;
  result?: { content?: Array<{ type: string; text: string }>; structuredContent?: unknown; isError?: boolean };
  error?: { code: number; message: string };
}

interface ToolList {
  tools: Array<{ name: string; description: string; inputSchema: { type: string; properties: unknown; required?: string[] } }>;
}

let dirs: IsolatedDirs;
let child: ChildProcessWithoutNullStreams;
let nextId = 100;
const pending = new Map<number | null, (response: RpcResponse) => void>();

function send(message: unknown): void {
  child.stdin.write(`${JSON.stringify(message)}\n`);
}

function call(method: string, params?: unknown): Promise<RpcResponse> {
  const id = nextId++;
  return new Promise((resolve) => {
    pending.set(id, resolve);
    send({ jsonrpc: "2.0", id, method, params });
  });
}

function tool(name: string, args: Record<string, unknown> = {}): Promise<RpcResponse> {
  return call("tools/call", { name, arguments: args });
}

function text(response: RpcResponse): string {
  return response.result?.content?.[0]?.text ?? "";
}

function structured<T>(response: RpcResponse): T {
  assert.ok(response.result, `不应是协议错误：${JSON.stringify(response.error)}`);
  assert.notEqual(response.result?.isError, true, text(response));
  return response.result?.structuredContent as T;
}

before(async () => {
  dirs = await useIsolatedDataDirs("rp-mcp-");
  // 部署运维走假 gh（不访问网络），验证从 stdio 协议到子进程的完整链路
  const fakeGh = join(import.meta.dirname, "fixtures", "fakeGh.mjs").replace(/\\/g, "/");
  process.env.RUNE_PROJECTS_GH_CMD = `"${process.execPath.replace(/\\/g, "/")}" "${fakeGh}"`;
  child = spawn(process.execPath, [join(import.meta.dirname, "..", "dist", "mcp.cjs")], {
    env: process.env,
  });
  let buffer = "";
  child.stdout.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf-8");
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      // stdout 上只允许出现协议消息：任何非 JSON 输出都会让这里抛错
      const message = JSON.parse(line) as RpcResponse;
      const key = typeof message.id === "number" ? message.id : null;
      const resolver = pending.get(key);
      if (resolver) {
        pending.delete(key);
        resolver(message);
      }
      newline = buffer.indexOf("\n");
    }
  });
  child.stderr.resume();
});

after(async () => {
  child.stdin.end();
  await new Promise((resolve) => child.once("exit", resolve));
  await dirs.restore();
});

test("initialize：协商协议版本并返回服务信息、能力声明与使用约定", async () => {
  const echo = (await call("initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "t", version: "0" },
  })).result as unknown as {
    protocolVersion: string;
    capabilities: Record<string, unknown>;
    serverInfo: { name: string };
    instructions: string;
  };
  assert.equal(echo.protocolVersion, "2025-03-26");
  assert.equal(echo.serverInfo.name, "rune-projects");
  assert.ok(echo.capabilities.tools);
  assert.match(echo.instructions, /register_service/);

  const unsupported = (await call("initialize", { protocolVersion: "1999-01-01" })).result as unknown as {
    protocolVersion: string;
  };
  assert.equal(unsupported.protocolVersion, "2025-06-18");

  send({ jsonrpc: "2.0", method: "notifications/initialized" });
  assert.deepEqual((await call("ping")).result, {});
});

test("tools/list：工具名唯一且都带描述与入参 schema", async () => {
  const list = (await call("tools/list")).result as unknown as ToolList;
  assert.equal(list.tools.length, 52);
  assert.equal(new Set(list.tools.map((item) => item.name)).size, list.tools.length);
  for (const item of list.tools) {
    assert.ok(item.description.length >= 6, `${item.name} 缺少描述`);
    assert.equal(item.inputSchema.type, "object");
    assert.ok(item.inputSchema.properties);
    const properties = item.inputSchema.properties as Record<string, unknown>;
    for (const key of item.inputSchema.required ?? []) {
      assert.ok(key in properties, `${item.name} 的 required 字段 ${key} 不在 properties 中`);
    }
  }
  const start = list.tools.find((item) => item.name === "start_service")!;
  assert.deepEqual(start.inputSchema.required, ["project", "service"]);
});

test("不等响应连发两条有依赖的请求：按到达顺序串行处理，后者能看到前者的结果", async () => {
  const created = tool("create_project", { name: "串行项目", description: "序列化验证" });
  const registered = tool("register_service", {
    project: "串行项目",
    name: "api",
    serviceType: "custom",
    startCommand: "node -e x",
    env: { TOKEN: "secret-value", OTHER: "x" },
    port: 0,
  });
  const [createdResponse, registeredResponse] = await Promise.all([created, registered]);
  const project = structured<{ project: { id: string; phase: string } }>(createdResponse).project;
  const service = structured<{ service: { id: string; projectId: string } }>(registeredResponse).service;
  assert.equal(project.phase, "initiation");
  assert.equal(service.projectId, project.id);

  const statuses = structured<{ statuses: Array<{ id: string; status: string }> }>(
    await tool("service_statuses", { project: "串行项目" }),
  );
  assert.deepEqual(statuses.statuses, [{ id: service.id, name: "api", status: "stopped", pid: null, healthStatus: "unknown", portHeldBy: null }]);
});

test("list_services 默认给 env 打码，显式要求时才返回真实值", async () => {
  const redacted = structured<{ services: Array<{ env: Record<string, string> }> }>(
    await tool("list_services", { project: "串行项目" }),
  );
  assert.deepEqual(redacted.services[0]?.env, { TOKEN: "<redacted>", OTHER: "<redacted>" });
  const revealed = structured<{ services: Array<{ env: Record<string, string> }> }>(
    await tool("list_services", { project: "串行项目", includeEnvValues: true }),
  );
  assert.equal(revealed.services[0]?.env.TOKEN, "secret-value");
});

test("参数与状态错误以 isError 返回并给出可操作的提示", async () => {
  const missing = await tool("start_service", { project: "串行项目" });
  assert.equal(missing.result?.isError, true);
  assert.match(text(missing), /参数 service 必须为非空字符串/);

  const unknownProject = await tool("list_services", { project: "不存在" });
  assert.match(text(unknownProject), /未找到项目「不存在」。可用：.*串行项目/);

  const badPort = await tool("update_service", { project: "串行项目", service: "api", port: 70000 });
  assert.match(text(badPort), /必须在 0-65535 之间/);

  const badEnum = await tool("create_todo", { project: "串行项目", title: "x", priority: "urgent" });
  assert.match(text(badEnum), /必须为以下之一：high\/medium\/low/);
});

test("id 与名称均可定位对象；服务名跨项目重名时要求给出项目", async () => {
  await tool("create_project", { name: "另一个项目" });
  const third = structured<{ project: { id: string } }>(await tool("create_project", { name: "第三个项目" }));

  // 「api」此刻只存在于「串行项目」：按名称定位服务、按 id 定位项目都可行
  const renamed = structured<{ service: { name: string; port: number } }>(
    await tool("update_service", { project: "串行项目", service: "api", port: 8123 }),
  );
  assert.equal(renamed.service.name, "api");
  assert.equal(renamed.service.port, 8123);
  const byProjectId = structured<{ services: unknown[] }>(await tool("list_services", { project: third.project.id }));
  assert.deepEqual(byProjectId.services, []);

  await tool("register_service", { project: "另一个项目", name: "api", serviceType: "custom", startCommand: "node -e y" });

  const ambiguous = await tool("stop_service", { service: "api" });
  assert.equal(ambiguous.result?.isError, true);
  assert.match(text(ambiguous), /服务名「api」在多个项目中出现，请同时给出项目：/);
  assert.ok(text(ambiguous).includes("串行项目") && text(ambiguous).includes("另一个项目"), text(ambiguous));

  const scoped = await tool("service_logs", { service: "api", project: "另一个项目" });
  assert.notEqual(scoped.result?.isError, true);
  assert.match(text(scoped), /暂无日志：该服务尚未由本插件启动过/);
});

test("待办与阶段：按名称定位项目，流转后阶段记录同步", async () => {
  await tool("create_todo", { project: "串行项目", title: "验收", priority: "high" });
  const todos = structured<{ todos: Array<{ title: string; status: string; priority: string }> }>(
    await tool("list_todos", { project: "串行项目" }),
  );
  assert.equal(todos.todos[0]?.title, "验收");
  assert.equal(todos.todos[0]?.priority, "high");

  const transition = structured<{ project: string; phase: string; records: Array<{ phase: string; status: string }> }>(
    await tool("transition_phase", { project: "串行项目", phase: "requirements" }),
  );
  assert.equal(transition.phase, "requirements");
  assert.equal(transition.records.find((record) => record.phase === "initiation")?.status, "completed");
  assert.equal(transition.records.find((record) => record.phase === "requirements")?.status, "active");

  const invalid = await tool("transition_phase", { project: "串行项目", phase: "design" });
  assert.equal(invalid.result?.isError, true);
});

test("服务组：成员可用名称登记，按拓扑启停的入参校验生效", async () => {
  const group = structured<{ group: { id: string; serviceIds: string[] } }>(
    await tool("create_service_group", { project: "串行项目", name: "核心", serviceIds: ["api"] }),
  );
  assert.equal(group.group.serviceIds.length, 1);
  const groups = structured<{ groups: Array<{ name: string }> }>(await tool("list_service_groups", { project: "串行项目" }));
  assert.deepEqual(groups.groups.map((item) => item.name), ["核心"]);

  const missingGroup = await tool("start_service_group", { project: "串行项目", group: "不存在" });
  assert.match(text(missingGroup), /未找到服务组「不存在」。可用：核心/);

  const deleted = await tool("delete_service_group", { project: "串行项目", group: "核心" });
  assert.notEqual(deleted.result?.isError, true);
});

test("部署运维：经协议调用假 gh，写操作默认预演，未绑定时有可操作的提示", async () => {
  await tool("create_service_group", {
    project: "串行项目",
    name: "部署组",
    repoUrl: "acme/widgets",
    deploy: { mergeChain: ["dev", "deploy"] },
  });
  const overview = structured<{ repo: { fullName: string }; mergeChain: string[]; branches: unknown[] }>(
    await tool("deploy_overview", { project: "串行项目", group: "部署组" }),
  );
  assert.equal(overview.repo.fullName, "acme/widgets");
  assert.deepEqual(overview.mergeChain, ["dev", "deploy"]);
  assert.ok(overview.branches.length > 0);

  const preview = structured<{ dryRun: boolean; action: string }>(
    await tool("deploy_rerun", { project: "串行项目", group: "部署组", run: 100 }),
  );
  assert.equal(preview.dryRun, true);

  const unbound = await tool("deploy_branches", { project: "串行项目", group: "核心" });
  assert.equal(unbound.result?.isError, true);
  assert.match(text(unbound), /未找到服务组/);

  const status = structured<{ githubCli: string | null }>(await tool("status"));
  assert.equal(status.githubCli, "gh version 9.9.9 (fake)");
});

test("协议错误码：未知工具 -32602、未知方法 -32601、非法 JSON -32700；通知不产生响应", async () => {
  const unknownTool = await call("tools/call", { name: "no_such_tool", arguments: {} });
  assert.equal(unknownTool.error?.code, -32602);

  const unknownMethod = await call("resources/list");
  assert.equal(unknownMethod.error?.code, -32601);

  const parseError = new Promise<RpcResponse>((resolve) => pending.set(null, resolve));
  child.stdin.write("{this is not json\n");
  assert.equal((await parseError).error?.code, -32700);

  // 通知不得产生响应：发一条后再发请求，下一次收到的响应必须属于该请求
  send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } });
  const pong = await call("ping");
  assert.deepEqual(pong.result, {});
});
