import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { listMicroservices } from "../src/node/core/services.ts";
import * as projects from "../src/node/core/projects.ts";
import { hasBrowser, startPanel, type ToolCall } from "./panelHarness.ts";
import { useIsolatedDataDirs } from "./helpers.ts";

/**
 * 面板交互回归：无头 Chrome 加载构建产物真实点击。截图核对与纯单测都覆盖不到 DOM 属性这类问题
 * （勾选框序号曾被写成 JS 属性而非 data-* 属性，导入时候选全变成 null）。
 */

test("面板「扫描导入」：勾选的候选应原样传给后端并登记为服务", async (t: TestContext) => {
  if (!hasBrowser()) {
    t.skip("未找到 Chrome / Edge");
    return;
  }
  const dirs = await useIsolatedDataDirs("rp-panel-scan-");
  const fixture = join(dirs.dataRoot, "fixture");
  for (const name of ["svc-a", "svc-b"]) {
    mkdirSync(join(fixture, name, ".venv", "Scripts"), { recursive: true });
    writeFileSync(join(fixture, name, "requirements.txt"), "fastapi\n");
    writeFileSync(join(fixture, name, ".venv", "Scripts", "python.exe"), "");
  }
  const project = await projects.createProject({ name: "空项目" });
  const { panel, close } = await startPanel();
  t.after(close);

  const { value, driverError, pageErrors, calls } = await panel.drive<{ scanned?: number; outcome?: string }>(
    `#project=${project.id}`,
    `
      await waitFor(() => buttonByText("扫描导入"), "项目详情");
      buttonByText("扫描导入").click();
      await waitFor(modal, "扫描对话框");
      set(modal().querySelector("input[type=text]"), ${JSON.stringify(fixture)});
      buttonByText("扫描", modal()).click();
      const scanned = await waitFor(() => {
        const count = all(".scan-item", modal()).length;
        return count > 0 ? count : 0;
      }, "扫描结果");
      const importButton = buttonByText("导入选中项", modal());
      await waitFor(() => !importButton.disabled, "导入按钮可用");
      importButton.click();
      const outcome = await waitFor(() => {
        const toast = document.getElementById("toast");
        if (toast && toast.classList.contains("show") && toast.textContent) return "toast: " + toast.textContent;
        const alert = modal() && modal().querySelector(".alert");
        if (alert) return "alert: " + alert.textContent;
        return null;
      }, "导入结果");
      return { scanned, outcome };
    `,
  );

  assert.equal(driverError, undefined, `驱动脚本出错：${driverError}`);
  assert.deepEqual(pageErrors, [], "页面不应有 JS 错误");
  assert.deepEqual(
    calls.filter((call: ToolCall) => call.isError),
    [],
    "面板调用不应报错",
  );
  assert.equal(value?.scanned, 2, `扫描应识别出夹具里的 2 个子项目：${JSON.stringify(value)}`);
  assert.equal(value?.outcome, "toast: 已登记 2 个服务，跳过 0 个同名服务。");
  assert.deepEqual(
    (await listMicroservices(project.id)).map((service) => service.name).sort(),
    ["svc-a", "svc-b"],
  );
});
