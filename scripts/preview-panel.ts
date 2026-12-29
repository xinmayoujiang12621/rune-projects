import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { liveDaemon, panelUrl } from "../src/node/core/daemon.ts";
import { createMicroservice, createServiceGroup, startMicroservice, stopAllServices } from "../src/node/core/services.ts";
import * as projects from "../src/node/core/projects.ts";
import { openDb } from "../src/node/core/store.ts";
import { useIsolatedDataDirs } from "../tests/helpers.ts";

const CHROME_CANDIDATES = [
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
];

const dirs = await useIsolatedDataDirs("rp-preview-");
const root = dirs.dataRoot;
process.env.RUNE_PROJECTS_SUPERVISOR_SCRIPT = join(import.meta.dirname, "..", "dist", "supervisor.cjs");
// 「部署」页走假 gh（tests/fixtures/fakeGh.mjs），预览不访问 GitHub
const fakeGh = join(import.meta.dirname, "..", "tests", "fixtures", "fakeGh.mjs").replace(/\\/g, "/");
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
  const child = spawn(process.execPath, [join(import.meta.dirname, "..", "dist", "daemon.cjs")], {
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

const outDir = mkdtempSync(join(tmpdir(), "rp-preview-shots-"));
const daemon = await startDaemon();
try {
  const base = panelUrl(liveDaemon()!);
  const ids = await seed();
  const chromePath: string = CHROME_CANDIDATES.find((candidate) => existsSync(candidate)) ?? "";
  if (!chromePath) throw new Error("未找到 Chrome / Edge，无法截图");

  type Page = [string, string, number, number, number?, boolean?];

  const pages: Page[] = [
    ["d01-overview-dark", "", 1280, 820, undefined, true],
    ["d02-services-dark", `#project=${ids.primary}`, 1280, 820, undefined, true],
    ["d03-logs-dark", `#project=${ids.primary}&tab=logs`, 1280, 820, undefined, true],
    ["d04-overview-light", "", 1280, 820],
    ["d05-services-light", `#project=${ids.primary}`, 1280, 820],
    ["d06-services-narrow", `#project=${ids.primary}`, 860, 820, undefined, true],
    ["d07-deploy-runs-dark", `#project=${ids.primary}&tab=deploy`, 1280, 820, 9000, true],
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
    await new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", () => resolve());
    });
    if (!existsSync(output)) throw new Error("预览截图缺失：" + name);
  }

  for (const [name, query, width, height, budget, dark] of pages) await shot(name, query, width, height, budget, dark);
} finally {
  await stopAllServices();
  if (daemon.exitCode === null) {
    daemon.kill();
    await new Promise((resolve) => daemon.once("exit", resolve));
  }
  (await openDb()).close();
  await dirs.restore();
}
console.log(outDir);
