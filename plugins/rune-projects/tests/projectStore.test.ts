import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { normalizePhase } from "../src/node/core/phases.ts";
import * as projects from "../src/node/core/projects.ts";
import { openDb } from "../src/node/core/store.ts";
import { useIsolatedDataDirs, type IsolatedDirs } from "./helpers.ts";

let dirs: IsolatedDirs;
before(async () => {
  dirs = await useIsolatedDataDirs("rp-projects-");
});
after(async () => {
  (await openDb()).close();
  await dirs.restore();
});

test("createProject 补全字段并建齐 9 条阶段记录（initiation 为 active）", async () => {
  const project = await projects.createProject({ name: "store-test", code: "store-1" });
  assert.equal(project.phase, "initiation");
  assert.equal(project.status, "active");
  assert.equal(project.totalTodos, 0);

  const records = await projects.listPhaseRecords(project.id);
  assert.equal(records.length, 9);
  const initiation = records.find((record) => record.phase === "initiation");
  assert.equal(initiation?.status, "active");
  assert.ok(records.filter((record) => record.phase !== "initiation").every((record) => record.status === "pending"));
});

test("项目代号唯一且只允许字母数字连字符", async () => {
  await assert.rejects(() => projects.createProject({ name: "a", code: "bad code" }), /项目代号仅允许/);
  await projects.createProject({ name: "dup", code: "dup-code" });
  await assert.rejects(() => projects.createProject({ name: "dup2", code: "dup-code" }), /项目代号已被使用/);
  await assert.rejects(() => projects.createProject({ name: "   " }), /项目名称不能为空/);
});

test("transitionToPhase/updateProject 只接受 4 段归并值；旧 9 阶段存储值只读兼容", async () => {
  const project = await projects.createProject({ name: "phases-test" });

  await assert.rejects(() => projects.transitionToPhase(project.id, "design"), /非法项目阶段: design/);
  await assert.rejects(() => projects.transitionToPhase(project.id, "staging"), /非法项目阶段: staging/);
  await assert.rejects(() => projects.updateProject(project.id, { phase: "monitoring" as never }), /非法项目阶段: monitoring/);
  let listed = await projects.listProjects();
  assert.equal(listed.find((item) => item.id === project.id)?.phase, "initiation");

  await projects.transitionToPhase(project.id, "requirements");
  listed = await projects.listProjects();
  assert.equal(listed.find((item) => item.id === project.id)?.phase, "requirements");
  const afterTransition = await projects.listPhaseRecords(project.id);
  assert.equal(afterTransition.find((record) => record.phase === "initiation")?.status, "completed");
  assert.equal(afterTransition.find((record) => record.phase === "requirements")?.status, "active");

  // 读兼容：模拟旧端写入旧 9 阶段值，listProjects 原样返回（不静默回写）
  const db = await openDb();
  db.prepare("UPDATE projects SET phase = ? WHERE id = ?").run("staging", project.id);
  const rawPhase = (await projects.listProjects()).find((item) => item.id === project.id)?.phase;
  assert.equal(rawPhase, "staging");
  assert.equal(normalizePhase(rawPhase!), "testing");

  await projects.updatePhaseRecord(project.id, "design", { notes: "需求澄清" });
  assert.equal((await projects.listPhaseRecords(project.id)).find((record) => record.phase === "design")?.notes, "需求澄清");

  await projects.transitionToPhase(project.id, "testing");
  await projects.updateProject(project.id, { phase: "development" });
  listed = await projects.listProjects();
  assert.equal(listed.find((item) => item.id === project.id)?.phase, "development");
});

test("todos CRUD 与项目统计", async () => {
  const project = await projects.createProject({ name: "todos-test" });
  await assert.rejects(() => projects.createTodo(project.id, { title: "  " }), /待办标题不能为空/);
  const todo = await projects.createTodo(project.id, { title: "写文档", priority: "high", dueDate: "2000-01-01" });
  assert.equal(todo.status, "pending");
  await projects.createTodo(project.id, { title: "另一条" });

  let stats = (await projects.listProjects()).find((item) => item.id === project.id)!;
  assert.equal(stats.totalTodos, 2);
  assert.equal(stats.doneTodos, 0);
  assert.equal(stats.overdueTodos, 1);

  await projects.updateTodo(todo.id, { status: "done" });
  const todos = await projects.listTodos(project.id);
  assert.equal(todos.find((item) => item.id === todo.id)?.status, "done");
  assert.ok(todos.find((item) => item.id === todo.id)?.completedAt);

  stats = (await projects.listProjects()).find((item) => item.id === project.id)!;
  assert.equal(stats.doneTodos, 1);
  assert.equal(stats.overdueTodos, 0);

  await projects.updateTodo(todo.id, { status: "pending" });
  assert.equal((await projects.listTodos(project.id)).find((item) => item.id === todo.id)?.completedAt, null);

  await projects.deleteTodo(todo.id);
  assert.equal((await projects.listTodos(project.id)).length, 1);
});

test("deleteProject 为软删除；getProjectWorkspacePath 分配工作区并写入项目上下文", async () => {
  const project = await projects.createProject({ name: "ws-test", description: "用于工作区测试" });
  const workspace = await projects.getProjectWorkspacePath(project.id);
  assert.ok(workspace.startsWith(join(dirs.dataRoot, "workspace")));
  assert.equal(readFileSync(join(workspace, ".x9-project"), "utf-8"), project.id);
  const agents = readFileSync(join(workspace, "AGENTS.md"), "utf-8");
  assert.match(agents, /项目名称：ws-test/);
  assert.match(agents, /用于工作区测试/);
  // 回写 root_path 后再次调用返回同一目录
  assert.equal(await projects.getProjectWorkspacePath(project.id), workspace);

  await projects.deleteProject(project.id);
  assert.equal((await projects.listProjects()).some((item) => item.id === project.id), false);
  assert.equal(existsSync(join(dirs.dataRoot, "data", "rune-projects.db")), true);
});
