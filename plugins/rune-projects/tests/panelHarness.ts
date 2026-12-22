import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { activate, deactivate, type ExtensionContext, type ViewDefinition } from "../src/node/extension.ts";
import { readDaemonRecord } from "../src/node/core/daemon.ts";
import { openDb } from "../src/node/core/store.ts";

/**
 * 面板点击测试的脚手架，两种宿主任选其一：
 * - 缺省：在隔离数据目录里用真实扩展激活路径跑面板工具，把构建产物 dist/panel.html 连同一个假的 window.zcode 桥接
 *   交给本地 HTTP 服务；
 * - daemon：直接拉起构建产物 dist/daemon.cjs，页面与工具调用走真实的 HTTP 桥接（不注入假的 window.zcode）。
 * 两种模式下都由无头 Chrome 按真实时间加载页面执行驱动脚本（经 Chrome 调试协议取回结果；不用虚拟时间，
 * 日志刷盘、轮询延迟这类真实时序才测得准）。桥接记录每一次面板调用（工具名、参数、是否报错、返回文本长度），
 * 页面错误（error / unhandledrejection）一并收集。
 */

const CHROME_CANDIDATES = [
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
];

export interface ToolCall {
  name: string;
  args: unknown;
  isError: boolean;
  text: string;
  len?: number;
}

export interface DriveResult<T = unknown> {
  value: T;
  driverError?: string;
  pageErrors: string[];
  calls: ToolCall[];
  /** 驱动脚本往结果对象上挂的其它字段（如逐步进度）。 */
  [key: string]: unknown;
}

export interface PanelHarness {
  /** 面板页面地址；query 形如 `#project=<id>&tab=logs`（见 main.ts 的深链接）。 */
  url(query: string): string;
  /** 新开一个页面执行驱动脚本（异步函数体，可用脚手架注入的 waitFor / buttonByLabel / field / set 等），返回它 return 的值。 */
  drive<T = unknown>(query: string, script: string): Promise<DriveResult<T>>;
}

export function hasBrowser(): boolean {
  return CHROME_CANDIDATES.some((candidate) => existsSync(candidate));
}

// 页面侧的记录器：JS 错误 + 面板调用。两种模式共用；daemon 模式经调试协议在文档创建前注入。
const COLLECTORS = `
window.__errors = [];
window.__calls = [];
window.addEventListener("error", (event) => window.__errors.push("error: " + (event.message || event)));
window.addEventListener("unhandledrejection", (event) => {
  const reason = event.reason;
  window.__errors.push("unhandledrejection: " + ((reason && (reason.stack || reason.message)) || reason));
});
const recordCall = (name, args, result) => {
  const text = result.isError ? String((result.content && result.content[0] && result.content[0].text) || "") : "";
  const body = result.structuredContent;
  window.__calls.push({ name, args, isError: Boolean(result.isError), text, len: body && typeof body.text === "string" ? body.text.length : undefined });
};`;

const HEAD = `<script>
${COLLECTORS}
window.zcode = {
  ready: async () => {},
  subscribe: () => () => {},
  hostContext: { theme: "dark", locale: "zh-CN" },
  callTool: async (name, args) => {
    const response = await fetch("/tool", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name, args }) });
    const result = await response.json();
    recordCall(name, args, result);
    return result;
  },
  onResourceUpdated: () => () => {},
  openExternal: async (input) => { window.__calls.push({ name: "openExternal", args: input, isError: false, text: "" }); },
};
</script>`;

// daemon 模式没有假桥接可挂钩：包一层 fetch，从真实的 /api/tool 请求与响应里记下调用
const FETCH_TAP = `
${COLLECTORS}
const realFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const response = await realFetch(input, init);
  if (String(input) === "/api/tool" && init && init.body) {
    try {
      const { name, args } = JSON.parse(init.body);
      recordCall(name, args, await response.clone().json());
    } catch (error) {
      window.__errors.push("fetch tap: " + error);
    }
  }
  return response;
};`;

const SCRIPT_SLOT = "/*__DRIVE_SCRIPT__*/";

// 驱动脚本的运行器：注入一组查找/等待/赋值的小工具，把页面错误与面板调用随返回值一起带回
const RUNNER = `(async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const waitFor = async (fn, label, tries = 800) => {
    for (let i = 0; i < tries; i += 1) {
      let value;
      try { value = fn(); } catch (error) { value = undefined; }
      if (value) return value;
      await sleep(25);
    }
    throw new Error("等待超时：" + label);
  };
  const norm = (text) => (text || "").replace(/\\s+/g, "");
  const all = (selector, root) => Array.from((root || document).querySelectorAll(selector));
  const label = (node) => norm(Array.from(node.childNodes).map((child) => (child.classList && child.classList.contains("icon") ? "" : child.textContent)).join(""));
  const buttonByText = (text, root) => all("button", root).find((node) => norm(node.textContent) === text);
  const buttonByLabel = (text, root) => all("button", root).find((node) => label(node) === text);
  const buttonByTitle = (title, root) => all("button", root).find((node) => node.getAttribute("title") === title);
  const modal = () => document.querySelector("#overlay.open .modal");
  const field = (label) => {
    const node = modal().querySelector('[aria-label="' + label + '"]');
    if (!node) throw new Error("找不到字段：" + label);
    return node;
  };
  const set = (node, value) => {
    const proto = node instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : node instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value").set.call(node, value);
    node.dispatchEvent(new Event("input", { bubbles: true }));
    node.dispatchEvent(new Event("change", { bubbles: true }));
  };
  const texts = (selector, root) => all(selector, root).map((node) => node.textContent.trim());
  const toastText = () => {
    const node = document.getElementById("toast");
    return node && node.classList.contains("show") ? node.textContent : "";
  };
  const out = { pageErrors: window.__errors, calls: window.__calls };
  try {
    out.value = await (async () => {
${SCRIPT_SLOT}
    })();
  } catch (error) {
    out.driverError = String((error && error.stack) || error);
  }
  return out;
})()`;

interface WsEvent {
  data?: unknown;
}

interface WsLike {
  send(data: string): void;
  close(): void;
  addEventListener(type: "open" | "message" | "error", listener: (event: WsEvent) => void, options?: { once?: boolean }): void;
}

const WebSocketClass = (globalThis as unknown as { WebSocket: new (url: string) => WsLike }).WebSocket;

interface PageSession {
  send<T = unknown>(method: string, params?: object): Promise<T>;
  close(): void;
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const guard = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer));
}

function openSession(url: string): Promise<PageSession> {
  return withTimeout(
    new Promise<PageSession>((resolve, reject) => {
      const socket = new WebSocketClass(url);
      let nextId = 1;
      const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
      socket.addEventListener("message", (event) => {
        const message = JSON.parse(String(event.data)) as { id?: number; result?: unknown; error?: { message: string } };
        if (message.id === undefined) return;
        const waiter = pending.get(message.id);
        if (!waiter) return;
        pending.delete(message.id);
        if (message.error) waiter.reject(new Error(message.error.message));
        else waiter.resolve(message.result);
      });
      socket.addEventListener("error", () => reject(new Error(`无法连接无头浏览器调试端口：${url}`)), { once: true });
      socket.addEventListener(
        "open",
        () => {
          resolve({
            send<T>(method: string, params: object = {}) {
              const id = nextId++;
              socket.send(JSON.stringify({ id, method, params }));
              return new Promise<T>((res, rej) => {
                pending.set(id, { resolve: (value) => res(value as T), reject: rej });
              });
            },
            close: () => socket.close(),
          });
        },
        { once: true },
      );
    }),
    15_000,
    "连接无头浏览器调试端口超时",
  );
}

interface ChromeHandle {
  port: number;
  close(): Promise<void>;
}

function launchChrome(chromePath: string, profile: string): Promise<ChromeHandle> {
  return new Promise((resolve, reject) => {
    mkdirSync(profile, { recursive: true });
    const child = spawn(
      chromePath,
      ["--headless=new", "--disable-gpu", "--no-first-run", "--remote-allow-origins=*", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank"],
      { stdio: "ignore" },
    );
    child.once("error", reject);
    const portFile = join(profile, "DevToolsActivePort");
    const startedAt = Date.now();
    const poll = (): void => {
      if (existsSync(portFile)) {
        const port = Number(readFileSync(portFile, "utf-8").split("\n")[0]);
        if (port > 0) {
          resolve({
            port,
            close: async () => {
              child.kill();
              await new Promise((done) => setTimeout(done, 300));
              rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
            },
          });
          return;
        }
      }
      if (Date.now() - startedAt > 20_000) {
        child.kill();
        reject(new Error("无头浏览器启动超时"));
        return;
      }
      setTimeout(poll, 100);
    };
    poll();
  });
}

/** 启动面板脚手架；数据目录须已由 useIsolatedDataDirs 重定向。真实拉起服务时传 supervisorScript（dist/supervisor.cjs）。 */
export async function startPanel(
  options: { supervisorScript?: string; daemon?: boolean } = {},
): Promise<{ panel: PanelHarness; close(): Promise<void> }> {
  const chromePath = CHROME_CANDIDATES.find((candidate) => existsSync(candidate));
  if (!chromePath) throw new Error("未找到 Chrome / Edge（调用方应先用 hasBrowser 判断并跳过）");
  if (options.supervisorScript) process.env.RUNE_PROJECTS_SUPERVISOR_SCRIPT = options.supervisorScript;

  let base: string;
  let cleanupBackend: () => Promise<void> = async () => undefined;
  if (options.daemon) {
    // 守护进程常驻到测试结束：空闲退出时间放长，由 close() 收掉
    const daemon = spawn(process.execPath, [join(import.meta.dirname, "..", "dist", "daemon.cjs")], {
      env: { ...process.env, RUNE_PROJECTS_DAEMON_IDLE_MS: String(60 * 60_000) },
      stdio: "ignore",
    });
    cleanupBackend = async () => {
      if (daemon.exitCode === null) {
        daemon.kill();
        await new Promise((resolve) => daemon.once("exit", resolve));
      }
    };
    const deadline = Date.now() + 15_000;
    let record = readDaemonRecord();
    while (!record && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      record = readDaemonRecord();
    }
    if (!record) throw new Error("守护进程未写出登记文件");
    base = `http://127.0.0.1:${record.port}/`;
  } else {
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
    cleanupBackend = async () => {
      await deactivate();
    };

    const pluginRoot = join(import.meta.dirname, "..");
    const entry = await readFileSync(join(pluginRoot, view.entry), "utf8");
    const html = entry.replace(/<head([^>]*)>/i, (match) => `${match}${HEAD}`);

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
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
    cleanupBackend = async () => {
      await new Promise((resolve) => server.close(resolve));
      await deactivate();
    };
  }
  const chrome = await launchChrome(chromePath, join(process.env.RUNE_PROJECTS_DATA_DIR ?? "", "chrome-profile"));

  const panel: PanelHarness = {
    url: (query) => `${base}${query}`,
    async drive<T = unknown>(query: string, driveScript: string): Promise<DriveResult<T>> {
      const url = `${base}${query}`;
      let session: PageSession;
      let targetId: string;
      if (options.daemon) {
        // 页面由守护进程托管，改不了 HTML：先开空白页挂上记录器再导航过去
        const target = (await fetch(`http://127.0.0.1:${chrome.port}/json/new?about:blank`, { method: "PUT" }).then((response) =>
          response.json(),
        )) as { id: string; webSocketDebuggerUrl: string };
        targetId = target.id;
        session = await openSession(target.webSocketDebuggerUrl);
        await session.send("Page.enable");
        await session.send("Page.addScriptToEvaluateOnNewDocument", { source: FETCH_TAP });
        await session.send("Page.navigate", { url });
      } else {
        const target = (await fetch(`http://127.0.0.1:${chrome.port}/json/new?${encodeURIComponent(url)}`, { method: "PUT" }).then((response) =>
          response.json(),
        )) as { id: string; webSocketDebuggerUrl: string };
        targetId = target.id;
        session = await openSession(target.webSocketDebuggerUrl);
      }
      try {
        await session.send("Runtime.enable");
        const deadline = Date.now() + 15_000;
        // 等面板页面加载完并跑起来（桥接已就位、首屏已请求）再执行驱动脚本
        const readyExpression = options.daemon
          ? "document.readyState === 'complete' && !document.querySelector('#app .boot')"
          : "document.readyState === 'complete' && typeof window.zcode === 'object'";
        while (Date.now() < deadline) {
          const ready = await session.send<{ result: { value: unknown } }>("Runtime.evaluate", {
            expression: readyExpression,
            returnByValue: true,
          });
          if (ready.result.value === true) break;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        const reply = await withTimeout(
          session.send<{ result: { value: unknown }; exceptionDetails?: { text?: string; exception?: { description?: string } } }>(
            "Runtime.evaluate",
            { expression: RUNNER.replace(SCRIPT_SLOT, () => driveScript), awaitPromise: true, returnByValue: true },
          ),
          120_000,
          "驱动脚本执行超时",
        );
        if (reply.exceptionDetails) {
          throw new Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text ?? "驱动脚本抛出异常");
        }
        return reply.result.value as DriveResult<T>;
      } finally {
        session.close();
        await fetch(`http://127.0.0.1:${chrome.port}/json/close/${targetId}`).catch(() => undefined);
      }
    },
  };
  return {
    panel,
    async close() {
      await chrome.close();
      await cleanupBackend();
      (await openDb()).close();
    },
  };
}
