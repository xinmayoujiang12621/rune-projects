#!/usr/bin/env node
import { enableDaemonMode } from "./core/daemon.ts";
import { resolveProject, resolveService } from "./core/lookup.ts";
import { evaluateRuntimeRecord, loadServiceRuntimeStore } from "./core/runtimeStore.ts";
import { stopAllServices, stopMicroservice } from "./core/services.ts";
import { runStdioServer } from "./mcp/main.ts";
import { tools } from "./mcp/tools.ts";
import type { Args } from "./mcp/args.ts";

const usage = `Rune Projects
  rune mcp                          启动标准输入输出 MCP 服务
  rune open                         打开本地管理面板
  rune projects                     列出项目
  rune status [项目]                 查看总体状态或项目服务状态
  rune start <项目> [服务]           按依赖启动，省略服务时启动整个项目
  rune stop <项目> [服务]            停止指定服务或整个项目
  rune logs <服务> [项目]            查看最近 100 行日志
项目和服务均可填名称或 ID。启动不会强制结束占用端口的进程。`;

async function run(name: string, args: Args = {}): Promise<void> {
  const tool = tools.find((entry) => entry.name === name);
  if (!tool) throw new Error(`工具不可用：${name}`);
  const result = await tool.handler(args);
  if (result && typeof result === "object") {
    if ("kind" in result && result.kind === "text" && "text" in result) {
      console.log(result.text);
      return;
    }
    if ("failed" in result && Array.isArray(result.failed) && result.failed.length) process.exitCode = 1;
  }
  console.log(JSON.stringify(result, null, 2));
}

async function stop(project: string, service?: string): Promise<void> {
  const { id } = await resolveProject(project);
  const target = service ? await resolveService(id, service) : undefined;
  const ids = target ? [target.id] : (await stopAllServices(id)).map((record) => record.serviceId);
  if (target) await stopMicroservice(target.id);
  const records = loadServiceRuntimeStore();
  const remaining = ids.filter((key) => evaluateRuntimeRecord(records[key]) !== "stopped");
  if (remaining.length) throw new Error(`以下服务未能停止，请检查进程权限：${remaining.join("、")}`);
  console.log(JSON.stringify({ stopped: ids }, null, 2));
}

async function main([command, ...args]: string[]): Promise<void> {
  if (command === "mcp" && !args.length) return runStdioServer();
  enableDaemonMode();
  if (args.length === 0) {
    if (!command || ["help", "--help", "-h"].includes(command)) return console.log(usage);
    if (command === "open") return run("open_panel");
    if (command === "projects") return run("list_projects");
    if (command === "status") return run("status");
  }
  if (args.length >= 1 && args.length <= 2 && args.every((arg) => arg.trim() && !arg.startsWith("-"))) {
    const [project, service] = args;
    if (command === "status" && !service) return run("service_statuses", { project });
    if (command === "logs") return run("service_logs", { service: args[0], project: args[1] });
    if (command === "stop") return stop(project, service);
    if (command === "start") {
      return run(service ? "start_service" : "start_all_services", { project, service, force: false });
    }
  }
  throw new Error(`命令或参数有误。\n${usage}`);
}

void main(process.argv.slice(2)).catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
