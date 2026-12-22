import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { after, before, type TestContext } from "node:test";
import { liveDaemon, panelUrl } from "../src/node/core/daemon.ts";
import { launchOwner, readLaunchEndpoint } from "../src/node/core/launchBridge.ts";
import { createMicroservice, getStatuses, stopAllServices } from "../src/node/core/services.ts";
import * as projects from "../src/node/core/projects.ts";
import { hasBrowser, startPanel, type DriveResult, type PanelHarness } from "./panelHarness.ts";
import { useIsolatedDataDirs, type IsolatedDirs } from "./helpers.ts";

/**
 * 守护进程托管的面板：页面由 daemon.cjs 下发、经真实的 /api/tool 调面板工具（不注入假的 window.zcode），
 * 托管徽标为守护进程，点「启动」后服务由守护进程拉起、点「停止」能停掉。
 */

let dirs: IsolatedDirs | undefined;
let panel: PanelHarness | undefined;
let closePanel: (() => Promise<void>) | undefined;

before(async () => {
  if (!hasBrowser()) return;
  dirs = await useIsolatedDataDirs("rp-panel-daemon-");
  // 「部署」页走假 gh，测试不访问 GitHub
  const fakeGh = join(import.meta.dirname, "fixtures", "fakeGh.mjs").replace(/\\/g, "/");
  process.env.RUNE_PROJECTS_GH_CMD = `"${process.execPath.replace(/\\/g, "/")}" "${fakeGh}"`;
  const harness = await startPanel({ daemon: true, supervisorScript: join(import.meta.dirname, "..", "dist", "supervisor.cjs") });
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

function clean(result: DriveResult): void {
  assert.equal(result.driverError, undefined, `驱动脚本出错：${result.driverError}`);
  assert.deepEqual(result.pageErrors, [], "页面不应有 JS 错误");
  assert.deepEqual(
    result.calls.filter((call) => call.isError),
    [],
    "面板调用不应报错",
  );
}

test("守护进程面板：经 HTTP 桥接渲染，启动/停止都走守护进程", async (t) => {
  const harness = h(t);
  assert.ok(dirs);
  const ticker = join(dirs.dataRoot, "ticker.cjs");
  writeFileSync(ticker, 'setInterval(() => console.log("tick"), 200);\n');
  const project = await projects.createProject({ name: "守护面板" });
  await createMicroservice(project.id, { name: "web-svc", serviceType: "custom", startCommand: `node ${ticker}` });

  const result = await harness.drive<{ badge: string | null; theme: string; rows: string[]; running: boolean }>(
    `#project=${project.id}`,
    `
      const rowNamed = (name) => all(".row").find((row) => row.querySelector(".row-name").textContent === name);
      const groupNamed = (name) => all(".group-head").find((head) => head.querySelector(".group-name").textContent === name);
      await waitFor(() => buttonByLabel("扫描导入"), "项目详情");
      groupNamed("未分组").click();
      const badge = document.querySelector(".badge-ok");
      const theme = document.documentElement.dataset.theme;
      const rows = texts(".row-name");
      buttonByTitle("启动（自动先拉起依赖）").click();
      await waitFor(() => rowNamed("web-svc").classList.contains("is-running"), "服务经守护进程拉起");
      const running = rowNamed("web-svc").classList.contains("is-running");
      await waitFor(() => buttonByTitle("停止（结束整棵进程树）"), "停止按钮出现");
      buttonByTitle("停止（结束整棵进程树）").click();
      await waitFor(() => buttonByTitle("启动（自动先拉起依赖）"), "服务已停止");
      return { badge: badge && badge.textContent, theme, rows, running };
    `,
  );
  clean(result);
  assert.equal(result.value.badge, "守护进程托管 · 服务跨会话持久");
  assert.ok(["dark", "light"].includes(result.value.theme), "主题跟随系统明暗");
  assert.deepEqual(result.value.rows, ["web-svc"]);
  assert.equal(result.value.running, true);
  assert.ok(result.calls.some((call) => call.name === "panel_action"), "启停经 /api/tool 调面板工具");
  assert.equal(result.calls.every((call) => call.name.startsWith("panel_")), true, "页面只调面板工具");

  const daemon = liveDaemon();
  assert.ok(daemon, "守护进程仍在世");
  assert.equal(harness.url(""), panelUrl(daemon), "脚手架的页面地址就是守护进程的面板地址");
  assert.equal(readLaunchEndpoint()?.owner, "daemon");
  assert.equal(launchOwner(), "daemon");
  assert.deepEqual(
    (await getStatuses(project.id)).map((status) => status.status),
    ["stopped"],
  );
});
