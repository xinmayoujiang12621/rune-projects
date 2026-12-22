/**
 * 开发用：在隔离的临时数据里起面板，并用无头 Chrome 截图。
 *   node --experimental-strip-types scripts/preview-panel.ts            ZCode 视图：真实扩展激活路径 + 假的 window.zcode
 *   node --experimental-strip-types scripts/preview-panel.ts --daemon   浏览器面板：真实守护进程（dist/daemon.cjs）托管页面
 * 产物：%TEMP%/rp-preview/*.png。不读写平台数据目录下的真实数据。
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import { activate, deactivate, type ExtensionContext, type ViewDefinition } from "../plugins/rune-projects/src/node/extension.ts";
import { liveDaemon, panelUrl } from "../plugins/rune-projects/src/node/core/daemon.ts";
import { createMicroservice, createServiceGroup, startMicroservice, stopAllServices } from "../plugins/rune-projects/src/node/core/services.ts";
import * as projects from "../plugins/rune-projects/src/node/core/projects.ts";
import { openDb } from "../plugins/rune-projects/src/node/core/store.ts";

const CHROME_CANDIDATES = [
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
];

const daemonMode = process.argv.includes("--daemon");
const root = mkdtempSync(join(tmpdir(), "rp-preview-"));
process.env.RUNE_PROJECTS_DATA_DIR = root;
process.env.RUNE_PROJECTS_SUPERVISOR_SCRIPT = join(import.meta.dirname, "..", "plugins", "rune-projects", "dist", "supervisor.cjs");
// 「部署」页走假 gh（tests/fixtures/fakeGh.mjs），预览不访问 GitHub
const fakeGh = join(import.meta.dirname, "..", "plugins", "rune-projects", "tests", "fixtures", "fakeGh.mjs").replace(/\\/g, "/");
process.env.RUNE_PROJECTS_GH_CMD = `"${process.execPath.replace(/\\/g, "/")}" "${fakeGh}"`;

const ticker = join(root, "ticker.cjs");
writeFileSync(
  ticker,
  [
    'console.log("Uvicorn running on http://0.0.0.0:8321 (Press CTRL+C to quit)");',
    'console.log("Started server process [" + process.pid + "]")',
    'console.log("Application startup complete.");',
    "let n = 0;",
    "setInterval(() => {",
    "  n += 1;",
    '  if (n % 7 === 0) console.error(`\\x1b[31mERROR\\x1b[0m    127.0.0.1 - "GET /api/health failed" 500`);',
    '  else console.log(`INFO:     127.0.0.1:0 - "GET /api/orders?page=${n}" 200 OK`);',
    "}, 250);",
  ].join("\n"),
  "utf-8",
);

async function seed(): Promise<Record<string, string>> {
  const fenghao = await projects.createProject({ name: "丰瑞", code: "fenghao", description: "B2B 供应链 SaaS：后台 + 雇员/供应商端", phaseLabel: "一期" });
  await projects.updateProject(fenghao.id, { rootPath: "D:\\projects\\suikong\\fenghao", phase: "development" });
  await projects.transitionToPhase(fenghao.id, "development");
  const backend = await createMicroservice(fenghao.id, {
    name: "fenghao-backend",
    serviceType: "fastapi",
    description: "FastAPI 主后端",
    localPath: "D:\\projects\\suikong\\fenghao\\backend",
    venvPath: "D:\\projects\\suikong\\fenghao\\backend\\.venv",
    entryPoint: "main:app",
    port: 8321,
    host: "0.0.0.0",
    healthCheckPath: "/api/health",
  });
  const admin = await createMicroservice(fenghao.id, {
    name: "fenghao-frontend-admin",
    serviceType: "react",
    localPath: "D:\\projects\\suikong\\fenghao\\frontend",
    startCommand: "pnpm exec vite --config apps/admin/vite.config.ts --host 0.0.0.0 --port 5323",
    port: 5323,
  });
  const employee = await createMicroservice(fenghao.id, {
    name: "fenghao-frontend-employee",
    serviceType: "react",
    localPath: "D:\\projects\\suikong\\fenghao\\frontend",
    startCommand: "pnpm exec vite --config apps/employee/vite.config.ts --host 0.0.0.0 --port 5321",
    port: 5321,
    dependsOn: [backend.id],
  });
  const supplier = await createMicroservice(fenghao.id, {
    name: "fenghao-frontend-supplier",
    serviceType: "react",
    localPath: "D:\\projects\\suikong\\fenghao\\frontend",
    startCommand: "pnpm exec vite --config apps/supplier/vite.config.ts --host 0.0.0.0 --port 5322",
    port: 5322,
    dependsOn: [backend.id],
  });
  await createMicroservice(fenghao.id, {
    name: "showcase-page",
    serviceType: "custom",
    description: "静态展示页",
    localPath: "D:\\projects\\skyplatform\\showcase",
    startCommand: "python -m http.server 15720 --bind 0.0.0.0",
    port: 15720,
  });
  await createServiceGroup(fenghao.id, {
    name: "丰瑞",
    description: "主业务：后台 + 雇员端 + 供应商端",
    serviceIds: [backend.id, admin.id, employee.id, supplier.id],
    repoUrl: "https://github.com/acme/widgets",
    environments: [
      { name: "prod", branch: "deploy" },
      { name: "staging", branch: "dev-deploy-to-test" },
    ],
    deploy: { mergeChain: ["dev", "dev-deploy-to-test", "deploy"] },
  });
  const tickerService = await createMicroservice(fenghao.id, {
    name: "订单同步任务",
    serviceType: "custom",
    notes: "演示用：真实拉起的进程，用于查看日志",
    startCommand: `node ${ticker}`,
    port: 15730,
  });
  await projects.updatePhaseRecord(fenghao.id, "requirements", { notes: "需求评审已通过" });

  const devtools = await projects.createProject({ name: "燧空 DevTools", code: "suikong-dev-tools", description: "研发工具集：配置中心、日志监控" });
  await projects.updateProject(devtools.id, { rootPath: "D:\\projects\\suikong\\suikong-pro\\suikongai-devtools", phase: "testing" });
  await projects.transitionToPhase(devtools.id, "testing");
  const dtBackend = await createMicroservice(devtools.id, {
    name: "devtools-backend",
    serviceType: "fastapi",
    localPath: "D:\\projects\\suikong\\suikong-pro\\suikongai-devtools\\backend",
    venvPath: "D:\\projects\\suikong\\suikong-pro\\suikongai-devtools\\backend\\.venv",
    entryPoint: "main:app",
    port: 19360,
    healthCheckPath: "/api/health",
    env: { DEPLOY_ENV: "local" },
  });
  await createMicroservice(devtools.id, {
    name: "devtools-frontend",
    serviceType: "react",
    localPath: "D:\\projects\\suikong\\suikong-pro\\suikongai-devtools\\frontend",
    startCommand: "pnpm run dev",
    port: 19361,
    dependsOn: [dtBackend.id],
  });
  await projects.createProject({ name: "本地 LLM 推理", description: "" });

  await startMicroservice(fenghao.id, tickerService.id);
  return { primary: fenghao.id, secondary: devtools.id, ticker: tickerService.id, employee: employee.id, supplier: supplier.id, admin: admin.id };
}

/** 浏览器面板模式：起真实的守护进程。要先于 seed 启动，演示服务才会经它拉起、徽标才显示「守护进程托管」。 */
async function startDaemon(): Promise<ChildProcess> {
  const child = spawn(process.execPath, [join(import.meta.dirname, "..", "plugins", "rune-projects", "dist", "daemon.cjs")], {
    env: { ...process.env, RUNE_PROJECTS_DAEMON_IDLE_MS: String(60 * 60_000) },
    stdio: "ignore",
  });
  const deadline = Date.now() + 15_000;
  while (!liveDaemon() && Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`守护进程提前退出（code ${child.exitCode}）`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (!liveDaemon()) throw new Error("守护进程未写出登记文件");
  return child;
}

const daemon = daemonMode ? await startDaemon() : undefined;
const ids = await seed();

const MOCK_BRIDGE = `<script>
(function () {
  const params = new URLSearchParams(location.search);
  window.zcode = {
    ready: async () => {},
    subscribe: (cb) => { window.addEventListener("zcode:globals", cb); return () => {}; },
    hostContext: { theme: params.get("theme") === "light" ? "light" : "dark", locale: "zh-CN" },
    callTool: async (name, args) => {
      const response = await fetch("/tool", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name, args }) });
      return response.json();
    },
    onResourceUpdated: () => () => {},
    openExternal: async () => {},
  };
  window.dispatchEvent(new Event("zcode:globals"));
})();
</script>`;

const outDir = join(tmpdir(), "rp-preview");
rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

let server: Server | undefined;
let base: string;
if (daemon) {
  base = panelUrl(liveDaemon()!);
} else {
  // 真实激活路径：拿到视图定义（入口 HTML 与面板工具）与拉起端点
  const registered: ViewDefinition[] = [];
  const context: ExtensionContext = {
    extension: { id: "rune-projects@preview", version: "0.0.0", path: "", dataPath: "" },
    log: { info: () => undefined, warn: () => undefined, error: () => undefined },
    views: {
      register: (id, definition) => {
        if (id === "projects") registered.push(definition);
      },
      open: async () => undefined,
    },
  };
  await activate(context);
  const [view] = registered;
  if (!view) throw new Error("view not registered");
  const tools = view.tools ?? {};

  const pluginRoot = join(import.meta.dirname, "..", "plugins", "rune-projects");
  const entry = await readFile(join(pluginRoot, view.entry), "utf8");
  const html = entry.replace(/<head([^>]*)>/i, (match) => `${match}${MOCK_BRIDGE}`);

  server = createServer(async (request, response) => {
    if (request.method === "POST" && request.url === "/tool") {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const { name, args } = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as { name: string; args: Record<string, unknown> };
      const tool = tools[name];
      response.writeHead(200, { "Content-Type": "application/json" });
      if (!tool) {
        response.end(JSON.stringify({ isError: true, content: [{ type: "text", text: `unknown tool ${name}` }] }));
        return;
      }
      try {
        const value = await tool.run(args ?? {});
        response.end(JSON.stringify({ content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value }));
      } catch (error) {
        response.end(JSON.stringify({ isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }] }));
      }
      return;
    }
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    response.end(html);
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
}

const chromePath: string = CHROME_CANDIDATES.find((candidate) => existsSync(candidate)) ?? "";
if (!chromePath) throw new Error("未找到 Chrome / Edge，无法截图");

// [文件名, 查询串, 宽, 高, 虚拟时间预算, 深色]; 浏览器面板的主题跟随系统明暗（最后一个元素），?theme= 只对假桥接有效
type Page = [string, string, number, number, number?, boolean?];

const pages: Page[] = daemon
  ? [
      ["d01-overview-dark", "", 1280, 820, undefined, true],
      ["d02-services-dark", `#project=${ids.primary}`, 1280, 820, undefined, true],
      ["d03-logs-dark", `#project=${ids.primary}&tab=logs`, 1280, 820, undefined, true],
      ["d04-overview-light", "", 1280, 820],
      ["d05-services-light", `#project=${ids.primary}`, 1280, 820],
      ["d06-services-narrow", `#project=${ids.primary}`, 860, 820, undefined, true],
      ["d07-deploy-runs-dark", `#project=${ids.primary}&tab=deploy`, 1280, 820, 9000, true],
    ]
  : [
      ["01-overview-dark", "", 1280, 820],
      ["02-services-dark", `#project=${ids.primary}`, 1280, 820],
      ["03-logs-dark", `#project=${ids.primary}&tab=logs`, 1280, 820],
      ["05-services-secondary", `#project=${ids.secondary}`, 1280, 820],
      ["06-overview-light", "?theme=light", 1280, 820],
      ["07-services-light", `?theme=light#project=${ids.primary}`, 1280, 820],
      ["08-service-dialog", `#project=${ids.primary}&dialog=service&service=${ids.employee}`, 1280, 820],
      ["09-group-dialog", `#project=${ids.primary}&dialog=group`, 1280, 820],
      ["10-scan-dialog", `#project=${ids.primary}&dialog=scan`, 1280, 820],
      ["11-services-narrow", `#project=${ids.primary}`, 860, 820],
      ["12-logs-narrow", `#project=${ids.primary}&tab=logs`, 860, 820],
      // 全视图（面板占满主区域）与停靠右栏两种实际宽度
      ["13-overview-wide", "", 1600, 980],
      ["14-services-wide", `#project=${ids.primary}`, 1600, 980],
      ["15-logs-wide", `#project=${ids.primary}&tab=logs`, 1600, 980],
      ["16-overview-docked", "", 680, 900],
      ["17-services-docked", `#project=${ids.primary}`, 680, 900],
      ["18-logs-docked", `#project=${ids.primary}&tab=logs`, 680, 900],
      // 部署页三个分区（经假 gh）：运行 / 分支 / 环境，深浅主题与停靠宽度
      ["19-deploy-runs-dark", `#project=${ids.primary}&tab=deploy`, 1280, 820, 9000],
      ["20-deploy-branches-dark", `#project=${ids.primary}&tab=deploy&deploy=branches`, 1280, 820, 9000],
      ["21-deploy-env-dark", `#project=${ids.primary}&tab=deploy&deploy=environments`, 1280, 820, 9000],
      ["22-deploy-runs-light", `?theme=light#project=${ids.primary}&tab=deploy`, 1280, 820, 9000],
      ["23-deploy-env-light", `?theme=light#project=${ids.primary}&tab=deploy&deploy=environments`, 1280, 820, 9000],
      ["24-deploy-branches-docked", `#project=${ids.primary}&tab=deploy&deploy=branches`, 680, 900, 9000],
      ["25-deploy-env-docked", `#project=${ids.primary}&tab=deploy&deploy=environments`, 680, 900, 9000],
      // 工作目录（0.3.1）：新建项目对话框的「工作目录」字段与详情页的目录编辑弹窗
      ["26-project-dialog", `#dialog=project`, 1280, 820],
      ["27-directory-dialog", `#project=${ids.primary}&dialog=directory`, 1280, 820],
    ];

async function shot(name: string, query: string, width: number, height: number, budget = 6000, dark = false): Promise<void> {
  const output = join(outDir, `${name}.png`);
  const profile = join(root, "profile");
  const child = spawn(
    chromePath,
    [
      "--headless=new",
      "--disable-gpu",
      "--hide-scrollbars",
      "--no-first-run",
      ...(dark ? ["--force-dark-mode"] : []),
      `--user-data-dir=${profile}`,
      `--window-size=${width},${height}`,
      "--virtual-time-budget=" + budget,
      `--screenshot=${output}`,
      `${base}${query}`,
    ],
    { stdio: "ignore" },
  );
  await new Promise<void>((resolve) => child.once("exit", resolve));
}

for (const [name, query, width, height, budget, dark] of pages) await shot(name, query, width, height, budget, dark);

await stopAllServices();
if (daemon) {
  daemon.kill();
  await new Promise((resolve) => daemon.once("exit", resolve));
} else {
  await deactivate();
}
(await openDb()).close();
server?.close();
await new Promise((resolve) => setTimeout(resolve, 400));
rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
for (const [name] of pages) {
  if (!existsSync(join(outDir, `${name}.png`))) console.log(`MISSING ${name}.png`);
}
console.log(outDir);
