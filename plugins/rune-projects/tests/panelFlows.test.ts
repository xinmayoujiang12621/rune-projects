import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { after, before, type TestContext } from "node:test";
import {
  createMicroservice,
  createServiceGroup,
  listMicroservices,
  startMicroservice,
  stopAllServices,
  stopMicroservice,
} from "../src/node/core/services.ts";
import * as projects from "../src/node/core/projects.ts";
import { hasBrowser, startPanel, type DriveResult, type PanelHarness } from "./panelHarness.ts";
import { useIsolatedDataDirs, type IsolatedDirs } from "./helpers.ts";

/**
 * 面板交互回归（无头 Chrome 按真实时间点击）：进详情/切标签页的即时渲染、轮询不重建、
 * 日志自动滚动、「未分组」编入服务组、表单校验提示、分组与服务的增改删、合并链对比失败的呈现、服务组收起展开。
 */

let dirs: IsolatedDirs | undefined;
let panel: PanelHarness | undefined;
let closePanel: (() => Promise<void>) | undefined;
let fixtureApi = "";
let tickerScript = "";

before(async () => {
  if (!hasBrowser()) return;
  dirs = await useIsolatedDataDirs("rp-panel-flows-");
  // 「部署」页走假 gh，测试不访问 GitHub
  const fakeGh = join(import.meta.dirname, "fixtures", "fakeGh.mjs").replace(/\\/g, "/");
  process.env.RUNE_PROJECTS_GH_CMD = `"${process.execPath.replace(/\\/g, "/")}" "${fakeGh}"`;
  fixtureApi = join(dirs.dataRoot, "fixture", "api");
  mkdirSync(join(fixtureApi, ".venv", "Scripts"), { recursive: true });
  writeFileSync(join(fixtureApi, "requirements.txt"), "fastapi\n");
  writeFileSync(join(fixtureApi, ".venv", "Scripts", "python.exe"), "");
  tickerScript = join(dirs.dataRoot, "ticker.cjs");
  writeFileSync(
    tickerScript,
    'let n = 0; setInterval(() => { n += 1; console.log("INFO line " + n + " GET /api/orders?page=" + n + " 200 OK"); }, 150);\n',
  );
  const harness = await startPanel({ supervisorScript: join(import.meta.dirname, "..", "dist", "supervisor.cjs") });
  panel = harness.panel;
  closePanel = harness.close;
});

after(async () => {
  if (!dirs) return;
  await stopAllServices().catch(() => undefined);
  await closePanel?.();
  await dirs.restore();
});

function h(t: TestContext): PanelHarness {
  if (!panel) {
    t.skip("未找到 Chrome / Edge");
    throw new Error("面板脚手架未启动");
  }
  return panel;
}

/** 驱动脚本不应出错，页面不应有 JS 错误，面板调用不应报错。 */
function clean(result: DriveResult): void {
  assert.equal(result.driverError, undefined, `驱动脚本出错：${result.driverError}`);
  assert.deepEqual(result.pageErrors, [], "页面不应有 JS 错误");
  assert.deepEqual(
    result.calls.filter((call) => call.isError),
    [],
    "面板调用不应报错",
  );
}

// 各场景共用的查找小工具，拼在每段驱动脚本的开头
const script = (body: string): string => `
  const titlesOf = (root) => all("button", root).map((node) => node.getAttribute("title")).filter(Boolean);
  const rowNamed = (name) => all(".row").find((row) => row.querySelector(".row-name").textContent === name);
  const groupNamed = (name) => all(".group-head").find((head) => head.querySelector(".group-name").textContent === name);
${body}`;

async function seed(name: string, services: Array<Parameters<typeof createMicroservice>[1]>): Promise<string> {
  const project = await projects.createProject({ name });
  for (const service of services) await createMicroservice(project.id, service);
  return project.id;
}

const IDLE = { serviceType: "custom" as const, localPath: "", startCommand: "node -e 0" };

test("进项目、切标签页时内容立即渲染，不等下一次轮询", async (t) => {
  const harness = h(t);
  const full = await seed("即时渲染", [
    { ...IDLE, name: "svc-a", localPath: fixtureApi, port: 18001 },
    { ...IDLE, name: "svc-b", localPath: fixtureApi },
  ]);
  const empty = await projects.createProject({ name: "空项目" });

  const shown = await harness.drive<{ heads: string[]; rows: string[]; tree: string[]; back: string[] }>(
    `#project=${full}`,
    script(`
      await waitFor(() => buttonByLabel("扫描导入"), "项目详情");
      // 默认收起：进详情的这一拍就该有分组头部，点开后服务行同步出现；标签页也是同步切出来
      const heads = texts(".group-name");
      groupNamed("未分组").click();
      const rows = texts(".row-name");
      buttonByLabel("日志").click();
      const tree = texts(".tree-name");
      buttonByLabel("服务管理").click();
      return { heads, rows, tree, back: texts(".row-name") };
    `),
  );
  clean(shown);
  assert.deepEqual(shown.value.heads, ["未分组"], "进项目详情时分组头部应立即出现，且默认收起");
  assert.deepEqual(shown.value.rows, ["svc-a", "svc-b"], "点开分组服务行应同步出现，不等轮询");
  assert.deepEqual(shown.value.tree, ["svc-a", "svc-b"], "切到日志页时服务树应立即出现");
  assert.deepEqual(shown.value.back, ["svc-a", "svc-b"], "切回服务管理时列表应立即出现，展开状态保留");

  const blank = await harness.drive<{ body: string }>(
    `#project=${empty.id}`,
    script(`
      await waitFor(() => buttonByLabel("添加服务"), "空项目详情");
      return { body: norm(document.querySelector(".services-list").textContent) };
    `),
  );
  clean(blank);
  assert.match(blank.value.body, /项目下还没有服务/, "空项目也应立即显示提示，而不是空白");
});

test("数据没变时轮询不重建列表与头部", async (t) => {
  const harness = h(t);
  const id = await seed("轮询", [
    { ...IDLE, name: "svc-a", localPath: fixtureApi },
    { ...IDLE, name: "svc-b", localPath: fixtureApi },
  ]);
  const result = await harness.drive<{ rowsKept: unknown[]; headKept: unknown; polls: number }>(
    `#project=${id}`,
    script(`
      await waitFor(() => groupNamed("未分组"), "详情");
      groupNamed("未分组").click();
      await waitFor(() => rowNamed("svc-a"), "展开未分组");
      all(".row").forEach((row, index) => { row.__mark = "row" + index; });
      document.getElementById("detail-head").firstChild.__mark = "head";
      const before = window.__calls.length;
      await sleep(6500);
      return {
        rowsKept: all(".row").map((row) => row.__mark),
        headKept: document.getElementById("detail-head").firstChild.__mark,
        polls: window.__calls.slice(before).filter((call) => call.name === "panel_project").length,
      };
    `),
  );
  clean(result);
  assert.deepEqual(result.value.rowsKept, ["row0", "row1"], "数据没变，服务行不应被重建（否则悬停态每拍被重置、按下的瞬间会丢点击）");
  assert.equal(result.value.headKept, "head", "数据没变，详情头部不应被重建");
  assert.ok(result.value.polls >= 2, "轮询本身应照常进行");
});

test("日志自动滚动：上翻查看时不被新日志拽回底部，重新勾选后继续跟随", async (t) => {
  const harness = h(t);
  const id = await seed("日志", [
    { name: "ticker", serviceType: "custom", localPath: dirs!.dataRoot, startCommand: `node ${tickerScript}`, port: 18999 },
  ]);
  const service = (await listMicroservices(id))[0]!;
  await startMicroservice(id, service.id);
  t.after(async () => stopMicroservice(service.id).catch(() => undefined));

  const result = await harness.drive<{ bottomAtStart: boolean; grew: boolean; keptTop: boolean; follows: boolean; hrefs: string[] }>(
    `#project=${id}&tab=logs`,
    script(`
      // 等日志多到溢出视图再上翻：没溢出时视图滚不动，内容变长跟着到底部是正确行为
      await waitFor(() => {
        const node = document.querySelector(".log-view");
        return node.textContent.length > 100 && node.scrollHeight > node.clientHeight + 80;
      }, "日志溢出视图");
      const view = document.querySelector(".log-view");
      const meta = () => document.querySelector(".log-meta").textContent;
      const atBottom = () => view.scrollHeight - view.clientHeight - view.scrollTop <= 4;
      const bottomAtStart = atBottom();
      const linesBefore = meta();
      view.scrollTop = 0;
      await sleep(2500);
      const grew = meta() !== linesBefore;
      const keptTop = view.scrollTop === 0;
      const auto = document.querySelector(".logs-tab input[type=checkbox]");
      auto.checked = false;
      auto.dispatchEvent(new Event("change", { bubbles: true }));
      auto.checked = true;
      auto.dispatchEvent(new Event("change", { bubbles: true }));
      await sleep(1500);
      const follows = atBottom();
      all(".tree-item .port-link")[0].click();
      await sleep(200);
      return { bottomAtStart, grew, keptTop, follows, hrefs: window.__calls.filter((call) => call.name === "openExternal").map((call) => call.args.href) };
    `),
  );
  clean(result);
  assert.equal(result.value.bottomAtStart, true, "刚打开日志页应贴在底部");
  assert.equal(result.value.grew, true, "测试期间日志应有增长");
  assert.equal(result.value.keptTop, true, "上翻查看时不应被新日志拽回底部");
  assert.equal(result.value.follows, true, "重新勾选自动滚动后应跟随到底部");
  assert.deepEqual(result.value.hrefs, ["http://localhost:18999/"], "点端口徽标应在浏览器打开该服务地址");
});

test("运行中的服务行显示「访问」按钮，点击在浏览器打开；未运行的不显示", async (t) => {
  const harness = h(t);
  const id = await seed("访问按钮", [
    { name: "web", serviceType: "custom", localPath: dirs!.dataRoot, startCommand: `node ${tickerScript}`, port: 18998 },
    { ...IDLE, name: "idle-svc", port: 18997 },
  ]);
  const web = (await listMicroservices(id)).find((service) => service.name === "web")!;
  await startMicroservice(id, web.id);
  t.after(async () => stopMicroservice(web.id).catch(() => undefined));

  const result = await harness.drive<{ hrefs: string[]; idleHasVisit: boolean }>(
    `#project=${id}`,
    script(`
      await waitFor(() => groupNamed("未分组"), "详情");
      groupNamed("未分组").click();
      const visitOf = (name) => { const row = rowNamed(name); return row && all("button", row).find((node) => label(node) === "访问"); };
      await waitFor(() => rowNamed("web") && visitOf("web"), "访问按钮出现（等轮询带上运行态）");
      const idleHasVisit = Boolean(visitOf("idle-svc"));
      visitOf("web").click();
      await sleep(200);
      return { hrefs: window.__calls.filter((call) => call.name === "openExternal").map((call) => call.args.href), idleHasVisit };
    `),
  );
  clean(result);
  assert.deepEqual(result.value.hrefs, ["http://localhost:18998/"], "点「访问」应在浏览器打开该服务地址");
  assert.equal(result.value.idleHasVisit, false, "未运行的服务不显示「访问」按钮");
});

test("「未分组」头部可直接把服务编入服务组", async (t) => {
  const harness = h(t);
  const id = await seed("未分组", [
    { ...IDLE, name: "svc-a", localPath: fixtureApi },
    { ...IDLE, name: "svc-b", localPath: fixtureApi },
  ]);
  const result = await harness.drive<{ buttons: string[]; title: string; members: string[]; groups: string[]; rowsInGroup: string[] }>(
    `#project=${id}`,
    script(`
      await waitFor(() => groupNamed("未分组"), "详情");
      const head = groupNamed("未分组");
      const buttons = titlesOf(head).filter((title) => title !== "启动" && title !== "停止" && title !== "收起" && title !== "展开");
      buttonByTitle("编入服务组", head).click();
      await waitFor(modal, "编入服务组对话框");
      const title = modal().querySelector("h2").textContent;
      const members = all(".check", modal()).map((item) => norm(item.textContent) + "=" + item.querySelector("input").checked);
      set(field("名称"), "常驻任务");
      buttonByLabel("新建服务组", modal()).click();
      await waitFor(() => !modal(), "保存关闭");
      await waitFor(() => texts(".group-name").includes("常驻任务"), "分组出现");
      return { buttons, title, members, groups: texts(".group-name"), rowsInGroup: texts(".group .row-name") };
    `),
  );
  clean(result);
  assert.deepEqual(result.value.buttons, ["编入服务组"], "未分组头部应有「编入服务组」入口");
  assert.equal(result.value.title, "把未分组服务编入服务组");
  assert.deepEqual(result.value.members, ["svc-a=true", "svc-b=true"], "未分组的服务应默认勾选");
  assert.deepEqual(result.value.groups, ["常驻任务"], "保存后不应再有未分组");
  assert.deepEqual(result.value.rowsInGroup, ["svc-a", "svc-b"]);
});

test("表单校验的报错面向使用者：名称留空、缺启动命令", async (t) => {
  const harness = h(t);
  const id = await seed("表单校验", [{ ...IDLE, name: "svc-a", localPath: fixtureApi }]);
  const result = await harness.drive<{ group: string; service: string; command: string }>(
    `#project=${id}`,
    script(`
      await waitFor(() => buttonByLabel("添加服务"), "详情");
      buttonByLabel("新建服务组").click();
      await waitFor(modal, "新建服务组对话框");
      buttonByLabel("新建服务组", modal()).click();
      const group = await waitFor(() => modal() && modal().querySelector(".alert"), "分组空名称报错");
      const groupText = group.textContent;
      buttonByLabel("取消", modal()).click();
      await waitFor(() => !modal(), "关闭分组对话框");

      buttonByLabel("添加服务").click();
      await waitFor(modal, "添加服务对话框");
      buttonByLabel("登记服务", modal()).click();
      const service = await waitFor(() => modal() && modal().querySelector(".alert"), "服务空名称报错");
      const serviceText = service.textContent;
      set(field("名称"), "no-command");
      buttonByLabel("登记服务", modal()).click();
      const command = await waitFor(() => modal() && modal().querySelector(".alert"), "缺启动命令报错");
      return { group: groupText, service: serviceText, command: command.textContent };
    `),
  );
  clean(result);
  assert.equal(result.value.group, "服务组名称不能为空");
  assert.equal(result.value.service, "服务名称不能为空");
  assert.equal(result.value.command, "请填写启动命令");
});

test("分组与服务的增改删：改名、环境与合并链都能保存，删分组不动服务", async (t) => {
  const harness = h(t);
  const id = await seed("增改删", [
    { ...IDLE, name: "svc-a", localPath: fixtureApi },
    { ...IDLE, name: "svc-b", localPath: fixtureApi },
  ]);

  const group = await harness.drive<{ created: string[]; renamed: string[]; env: string[][]; chain: string }>(
    `#project=${id}`,
    script(`
      await waitFor(() => groupNamed("未分组"), "详情");
      buttonByLabel("新建服务组").click();
      await waitFor(modal, "新建服务组对话框");
      set(field("名称"), "后端组");
      buttonByLabel("新建服务组", modal()).click();
      await waitFor(() => !modal(), "新建关闭");
      await waitFor(() => texts(".group-name").includes("后端组"), "分组出现");
      const created = texts(".group-name");

      buttonByTitle("编辑服务组").click();
      await waitFor(modal, "编辑对话框");
      set(field("名称"), "核心组");
      buttonByLabel("+添加环境", modal()).click();
      const row = all(".env-row", modal())[0];
      set(all("input", row)[0], "staging");
      set(all("input", row)[1], "staging-deploy");
      set(field("合并链"), "dev, qa -> deploy");
      buttonByLabel("保存", modal()).click();
      await waitFor(() => !modal(), "保存关闭");
      await waitFor(() => texts(".group-name").includes("核心组"), "改名生效");
      const renamed = texts(".group-name");

      buttonByTitle("编辑服务组").click();
      await waitFor(modal, "重开对话框");
      const env = all(".env-row", modal()).map((item) => all("input", item).map((input) => input.value));
      const chain = field("合并链").value;
      buttonByLabel("取消", modal()).click();
      await waitFor(() => !modal(), "关闭");
      return { created, renamed, env, chain };
    `),
  );
  clean(group);
  assert.deepEqual(group.value.created, ["后端组"]);
  assert.deepEqual(group.value.renamed, ["核心组"], "分组改名应生效");
  assert.deepEqual(group.value.env.map((cells) => cells.slice(0, 2)), [["staging", "staging-deploy"]], "环境行应保存");
  assert.equal(group.value.chain, "dev → qa → deploy", "合并链应保存并规范化显示");

  const service = await harness.drive<{ added: string[]; rows: string[]; port: string; left: string }>(
    `#project=${id}`,
    script(`
      // 上一步的「核心组」含 svc-a / svc-b：进来默认收起，先点开
      await waitFor(() => groupNamed("核心组"), "详情");
      groupNamed("核心组").click();
      await waitFor(() => rowNamed("svc-a"), "展开核心组");
      buttonByLabel("添加服务").click();
      await waitFor(modal, "添加服务对话框");
      set(field("名称"), "svc-new");
      set(modal().querySelector(".inline input"), ${JSON.stringify(fixtureApi)});
      buttonByLabel("探测", modal()).click();
      await waitFor(() => modal().querySelector(".hint"), "探测完成");
      set(field("类型"), "custom");
      set(field("启动命令"), "node -e 0");
      buttonByLabel("登记服务", modal()).click();
      await waitFor(() => !modal(), "登记关闭");
      await waitFor(() => rowNamed("svc-new"), "新服务行");
      const added = texts(".row-name");

      buttonByTitle("编辑", rowNamed("svc-new")).click();
      await waitFor(modal, "编辑服务对话框");
      set(field("名称"), "svc-renamed");
      set(field("端口"), "18055");
      buttonByLabel("保存", modal()).click();
      await waitFor(() => !modal(), "保存关闭");
      await waitFor(() => rowNamed("svc-renamed"), "改名生效");
      const rows = texts(".row-name");
      const port = rowNamed("svc-renamed").querySelector(".port-link").textContent;

      buttonByTitle("删除", rowNamed("svc-renamed")).click();
      await waitFor(modal, "删除确认");
      buttonByLabel("删除", modal()).click();
      await waitFor(() => !modal(), "确认关闭");
      await waitFor(() => !rowNamed("svc-renamed"), "行消失");
      return { added, rows, port, left: norm(document.querySelector(".services-list").textContent) };
    `),
  );
  clean(service);
  assert.deepEqual(service.value.added, ["svc-a", "svc-b", "svc-new"]);
  assert.deepEqual(service.value.rows, ["svc-a", "svc-b", "svc-renamed"], "服务改名应生效");
  assert.equal(service.value.port, ":18055", "端口修改应生效");
  assert.doesNotMatch(service.value.left, /svc-renamed/, "服务删除后不应再出现");

  // 进来默认收起，不用点开也能删组；删掉后服务回到「未分组」，它应跟着展开，不能看着像被删了
  const removed = await harness.drive<{ groups: string[]; rows: string[] }>(
    `#project=${id}`,
    script(`
      await waitFor(() => groupNamed("核心组"), "详情");
      buttonByTitle("删除服务组（不删除服务）").click();
      await waitFor(modal, "确认框");
      buttonByLabel("删除", modal()).click();
      await waitFor(() => !texts(".group-name").includes("核心组"), "分组消失");
      return { groups: texts(".group-name"), rows: texts(".row-name") };
    `),
  );
  clean(removed);
  assert.deepEqual(removed.value.groups, ["未分组"], "删除分组后服务回到未分组");
  assert.deepEqual(removed.value.rows, ["svc-a", "svc-b"], "删除分组不应删除服务（svc-new 已在上一步改名后删除）");
});

interface Snapshot {
  open: string[];
  rows: string[];
}

test("服务组默认收起，点头部展开/收起；展开状态不被重建与切标签页打断，重新进项目回到默认", async (t) => {
  const harness = h(t);
  const id = await seed("折叠", [
    { ...IDLE, name: "svc-a", localPath: fixtureApi },
    { ...IDLE, name: "svc-b", localPath: fixtureApi },
    { ...IDLE, name: "svc-c", localPath: fixtureApi },
  ]);
  const services = await listMicroservices(id);
  await createServiceGroup(id, { name: "后端组", serviceIds: services.slice(0, 2).map((service) => service.id) });
  await createServiceGroup(id, { name: "空组" });

  interface Grouped {
    heads: string[];
    entry: Snapshot;
    opened: Snapshot;
    closed: Snapshot;
    viaButton: Snapshot;
    whileEditing: string[];
    afterEdit: Snapshot;
    afterRebuild: Snapshot;
    afterTabSwitch: Snapshot;
    afterCreate: Snapshot;
    reentered: Snapshot;
  }
  const grouped = await harness.drive<Grouped>(
    `#project=${id}`,
    script(`
      await waitFor(() => groupNamed("后端组"), "详情");
      const sectionOf = (name) => groupNamed(name).closest(".group");
      const openGroups = () => all(".group.is-open .group-name").map((node) => node.textContent);
      const snapshot = () => ({ open: openGroups(), rows: texts(".row-name") });
      const heads = texts(".group-name");
      const entry = snapshot();

      groupNamed("后端组").click();
      const opened = snapshot();
      groupNamed("后端组").click();
      const closed = snapshot();
      // 点名称按钮只切一次（事件不冒泡到头部，不会连切两次）
      groupNamed("后端组").querySelector(".group-name").closest("button").click();
      const viaButton = snapshot();

      buttonByTitle("编辑服务组", groupNamed("后端组")).click();
      await waitFor(modal, "编辑对话框");
      const whileEditing = openGroups();
      buttonByLabel("取消", modal()).click();
      await waitFor(() => !modal(), "关闭");

      // 编辑并保存不改变展开状态：收着的「空组」保存后仍然收着
      sectionOf("空组").__mark = "old";
      buttonByTitle("编辑服务组", groupNamed("空组")).click();
      await waitFor(modal, "编辑空组");
      set(field("描述"), "改过");
      buttonByLabel("保存", modal()).click();
      await waitFor(() => sectionOf("空组").__mark !== "old", "保存后重建");
      const afterEdit = snapshot();

      sectionOf("后端组").__mark = "old";
      await window.zcode.callTool("panel_update_project", { projectId: ${JSON.stringify(id)}, project: { description: "改一下" } });
      await waitFor(() => sectionOf("后端组").__mark !== "old", "列表重建");
      const afterRebuild = snapshot();

      buttonByLabel("日志").click();
      buttonByLabel("服务管理").click();
      await waitFor(() => groupNamed("后端组"), "回到服务管理");
      const afterTabSwitch = snapshot();

      buttonByLabel("新建服务组").click();
      await waitFor(modal, "新建对话框");
      set(field("名称"), "新组");
      buttonByLabel("新建服务组", modal()).click();
      await waitFor(() => texts(".group-name").includes("新组"), "新组出现");
      const afterCreate = snapshot();

      buttonByLabel("项目总览").click();
      await waitFor(() => all(".project-card").some((card) => card.textContent.includes("折叠")), "总览");
      all(".project-card").find((card) => card.textContent.includes("折叠")).click();
      await waitFor(() => groupNamed("后端组"), "再次进详情");
      const reentered = snapshot();
      return { heads, entry, opened, closed, viaButton, whileEditing, afterEdit, afterRebuild, afterTabSwitch, afterCreate, reentered };
    `),
  );
  clean(grouped);
  const v = grouped.value;
  assert.deepEqual(v.heads, ["后端组", "空组", "未分组"]);
  assert.deepEqual(v.entry, { open: [], rows: [] }, "进项目时服务组默认收起");
  assert.deepEqual(v.opened, { open: ["后端组"], rows: ["svc-a", "svc-b"] }, "点头部展开，其它组不动");
  assert.deepEqual(v.closed, { open: [], rows: [] }, "再点收起");
  assert.deepEqual(v.viaButton, { open: ["后端组"], rows: ["svc-a", "svc-b"] }, "点名称按钮应展开，不应连切两次");
  assert.deepEqual(v.whileEditing, ["后端组"], "头部上的操作按钮不应触发折叠");
  assert.deepEqual(v.afterEdit, { open: ["后端组"], rows: ["svc-a", "svc-b"] }, "编辑服务组保存后不应改变展开状态");
  assert.deepEqual(v.afterRebuild, { open: ["后端组"], rows: ["svc-a", "svc-b"] }, "数据变化重建列表后展开状态应保留");
  assert.deepEqual(v.afterTabSwitch, { open: ["后端组"], rows: ["svc-a", "svc-b"] }, "切走再切回标签页应保留");
  // 新建服务组默认勾选未分组的服务：svc-c 随之入组，新组展开着让人看到结果
  assert.deepEqual(v.afterCreate, { open: ["后端组", "新组"], rows: ["svc-a", "svc-b", "svc-c"] }, "新建的服务组应展开");
  assert.deepEqual(v.reentered, { open: [], rows: [] }, "返回总览再进来应回到默认收起");

  // 项目里只有「未分组」一个分区：同样默认收起，不留例外
  const plainId = await seed("只有未分组", [{ ...IDLE, name: "svc-x", localPath: fixtureApi }]);
  const plain = await harness.drive<{ entry: Snapshot; opened: Snapshot; kept: Snapshot }>(
    `#project=${plainId}`,
    script(`
      await waitFor(() => groupNamed("未分组"), "详情");
      const openGroups = () => all(".group.is-open .group-name").map((node) => node.textContent);
      const snapshot = () => ({ open: openGroups(), rows: texts(".row-name") });
      const entry = snapshot();
      groupNamed("未分组").click();
      const opened = snapshot();
      buttonByLabel("日志").click();
      buttonByLabel("服务管理").click();
      await waitFor(() => groupNamed("未分组"), "回到服务管理");
      return { entry, opened, kept: snapshot() };
    `),
  );
  clean(plain);
  assert.deepEqual(plain.value.entry, { open: [], rows: [] }, "只有「未分组」一个分区时也应默认收起");
  assert.deepEqual(plain.value.opened, { open: ["未分组"], rows: ["svc-x"] }, "点头部展开");
  assert.deepEqual(plain.value.kept, { open: ["未分组"], rows: ["svc-x"] }, "手动展开后切标签页应保留");
});

test("合并链里有远端不存在的分支时显示原因，而不是一直「检查中…」", async (t) => {
  const harness = h(t);
  const id = await seed("合并链", [{ ...IDLE, name: "svc-a", localPath: fixtureApi }]);
  await createServiceGroup(id, {
    name: "部署组",
    repoUrl: "https://github.com/acme/widgets",
    deploy: { mergeChain: ["dev", "ghost-branch", "deploy"] },
  });
  const result = await harness.drive<{ text: string; stuck: boolean }>(
    `#project=${id}`,
    script(`
      await waitFor(() => buttonByLabel("部署"), "详情");
      buttonByLabel("部署").click();
      await waitFor(() => all(".seg-item").find((item) => norm(item.textContent) === "分支"), "分区栏");
      all(".seg-item").find((item) => norm(item.textContent) === "分支").click();
      const error = await waitFor(() => document.querySelector(".chain-error"), "合并链错误提示");
      return { text: error.textContent, stuck: norm(document.querySelector(".tab-deploy").textContent).includes("检查中") };
    `),
  );
  // 这一环的对比调用本就失败（远端没有该分支），只断言页面自身不出错
  assert.equal(result.driverError, undefined, `驱动脚本出错：${result.driverError}`);
  assert.deepEqual(result.pageErrors, [], "页面不应有 JS 错误");
  assert.match(result.value.text, /分支不存在/, "对比失败的一环应显示原因");
  assert.equal(result.value.stuck, false, "不应再有停在「检查中…」的环节");
});
