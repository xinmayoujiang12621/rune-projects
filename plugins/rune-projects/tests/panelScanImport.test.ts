import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { activate, deactivate, type ExtensionContext, type ExtensionView, type ViewDefinition } from "../src/node/extension.ts";
import { listMicroservices } from "../src/node/core/services.ts";
import * as projects from "../src/node/core/projects.ts";
import { openDb } from "../src/node/core/store.ts";
import { useIsolatedDataDirs } from "./helpers.ts";

/**
 * 面板交互回归：用无头 Chrome 加载构建产物 dist/panel.html，真实点击走完整条链路
 * （面板 DOM → 桥接 → 面板工具 → 存储层）。面板是内联 HTML，截图核对与纯单测都覆盖不到
 * DOM 属性这类问题。找不到 Chrome / Edge 时跳过。
 */

const CHROME_CANDIDATES = [
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
];

const MOCK_BRIDGE = `<script>
(function () {
  window.zcode = {
    ready: async () => {},
    subscribe: () => () => {},
    hostContext: { theme: "dark", locale: "zh-CN" },
    callTool: async (name, args) => {
      const response = await fetch("/tool", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name, args }) });
      return response.json();
    },
    onResourceUpdated: () => () => {},
    openExternal: async () => {},
  };
})();
</script>`;

// 驱动脚本：进项目 → 点「扫描导入」→ 填根目录 → 扫描 → 导入选中项，把每一步的结果写进 DOM 供断言
const DRIVER = `<script>
(async () => {
  const out = {};
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const waitFor = async (fn, label) => {
    for (let i = 0; i < 600; i += 1) {
      const value = fn();
      if (value) return value;
      await sleep(25);
    }
    throw new Error("等待超时：" + label);
  };
  const buttonByText = (text) =>
    Array.from(document.querySelectorAll("button")).find((node) => node.textContent.replace(/\\s+/g, "") === text);
  try {
    await waitFor(() => document.querySelector(".project-card"), "项目卡片");
    document.querySelector(".project-card").click();
    const open = () => buttonByText("扫描导入");
    await waitFor(open, "扫描导入按钮");
    open().click();
    const input = await waitFor(() => document.querySelector("#overlay.open .modal input[type=text]"), "扫描输入框");
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, __ROOT__);
    buttonByText("扫描").click();
    out.scanned = await waitFor(() => {
      const count = document.querySelectorAll(".scan-item").length;
      return count > 0 ? count : 0;
    }, "扫描结果");
    const importButton = buttonByText("导入选中项");
    await waitFor(() => !importButton.disabled, "导入按钮可用");
    importButton.click();
    out.outcome = await waitFor(() => {
      const toast = document.getElementById("toast");
      if (toast && toast.classList.contains("show") && toast.textContent) return "toast: " + toast.textContent;
      const alert = document.querySelector("#overlay.open .alert");
      if (alert) return "alert: " + alert.textContent;
      return null;
    }, "导入结果");
  } catch (error) {
    out.outcome = "driver-error: " + (error && error.message);
  }
  const node = document.createElement("pre");
  node.id = "drive-result";
  node.textContent = JSON.stringify(out);
  document.body.appendChild(node);
})();
</script>`;

interface DriveOutcome {
  scanned?: number;
  outcome?: string;
}

function parseOutcome(dom: string): DriveOutcome {
  const match = /<pre id="drive-result">([\s\S]*?)<\/pre>/.exec(dom);
  if (!match) throw new Error("驱动脚本没有写出结果（页面可能没跑完）");
  const decode = (text: string) => text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
  return JSON.parse(decode(match[1]!)) as DriveOutcome;
}

function renderDom(chromePath: string, url: string, profile: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      chromePath,
      ["--headless=new", "--disable-gpu", "--no-first-run", `--user-data-dir=${profile}`, "--virtual-time-budget=15000", "--dump-dom", url],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    let dom = "";
    child.stdout.setEncoding("utf-8");
    child.stdout.on("data", (chunk: string) => {
      dom += chunk;
    });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("无头浏览器超时"));
    }, 60_000);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", () => {
      clearTimeout(timer);
      resolve(dom);
    });
  });
}

test("面板「扫描导入」：勾选的候选应原样传给后端并登记为服务", async (t: TestContext) => {
  const chromePath = CHROME_CANDIDATES.find((candidate) => existsSync(candidate));
  if (!chromePath) {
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

  const registered: ViewDefinition[] = [];
  const context: ExtensionContext = {
    extension: { id: "rune-projects@test", version: "0.0.0", path: "", dataPath: "" },
    log: { info: () => undefined, warn: () => undefined, error: () => undefined },
    views: {
      register: (id, definition) => {
        if (id === "projects") registered.push(definition);
      },
      open: async () => undefined,
    },
  };
  await activate(context);
  const view = registered[0];
  if (!view) throw new Error("view not registered");
  const tools = view.tools ?? {};
  const fakeView = { id: "v", viewId: "projects", notify: () => undefined, onDidClose: () => ({ dispose() {} }) } as unknown as ExtensionView;

  const pluginRoot = join(import.meta.dirname, "..");
  const entry = await readFileSync(join(pluginRoot, view.entry), "utf8");
  const inject = `<head>$1${MOCK_BRIDGE}${DRIVER.replace("__ROOT__", JSON.stringify(fixture))}`;
  const html = entry.replace(/<head([^>]*)>/i, inject);

  const server = createServer(async (request, response) => {
    if (request.method === "POST" && request.url === "/tool") {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const { name, args } = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as { name: string; args: Record<string, unknown> };
      response.writeHead(200, { "Content-Type": "application/json" });
      const tool = tools[name];
      if (!tool) {
        response.end(JSON.stringify({ isError: true, content: [{ type: "text", text: `unknown tool ${name}` }] }));
        return;
      }
      try {
        const value = await tool.run(args ?? {}, { view: fakeView });
        response.end(JSON.stringify({ content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value }));
      } catch (error) {
        response.end(JSON.stringify({ isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }] }));
      }
      return;
    }
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    response.end(html);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;

  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await deactivate();
    (await openDb()).close();
    rmSync(dirs.dataRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  const dom = await renderDom(chromePath, `http://127.0.0.1:${port}/`, join(dirs.dataRoot, "chrome-profile"));
  const services = await listMicroservices(project.id);

  const outcome = parseOutcome(dom);
  assert.equal(outcome.scanned, 2, `扫描应识别出夹具里的 2 个子项目：${JSON.stringify(outcome)}`);
  assert.equal(outcome.outcome, "toast: 已登记 2 个服务，跳过 0 个同名服务。");
  assert.deepEqual(
    services.map((service) => service.name).sort(),
    ["svc-a", "svc-b"],
  );
});
