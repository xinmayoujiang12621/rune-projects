/**
 * 面板 ↔ 后端的桥接，两种宿主：
 * - ZCode 视图：宿主注入 window.zcode（CSP 禁止 fetch，所有读写都经 callTool 走扩展后端的面板工具）；
 * - 守护进程（daemon.cjs）：页面由 127.0.0.1 上的守护进程托管，访问令牌写在 <meta name="rune-panel-token">，
 *   读写经同源 fetch 调 /api/tool，主题跟随系统。
 */

export interface HostContext {
  theme?: string;
  locale?: string;
  displayMode?: string;
  styles?: { variables?: Record<string, string> };
}

export interface ToolResult<T = unknown> {
  content?: Array<{ type: string; text: string }>;
  structuredContent?: T;
  isError?: boolean;
}

export interface PanelBridge {
  ready(): Promise<void>;
  subscribe(callback: () => void): () => void;
  hostContext?: HostContext;
  callTool<T = unknown>(name: string, args?: Record<string, unknown>): Promise<ToolResult<T>>;
  onResourceUpdated(callback: (uri: string) => void): () => void;
  openExternal(input: { href: string }): Promise<void>;
  /** 守护进程模式的保活：面板开着时定期调用，守护进程才不会按空闲退出。 */
  ping?(): Promise<void>;
}

declare global {
  interface Window {
    zcode?: PanelBridge;
  }
}

const TOKEN_META = 'meta[name="rune-panel-token"]';
const TOKEN_PLACEHOLDER = "__RUNE_PANEL_TOKEN__";

function readDaemonToken(): string | null {
  const content = document.querySelector(TOKEN_META)?.getAttribute("content") ?? "";
  return content.length > 0 && content !== TOKEN_PLACEHOLDER ? content : null;
}

async function post(path: string, token: string, body: unknown): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
  } catch {
    throw new Error("面板服务已断开连接（守护进程已退出），请重新打开面板");
  }
  if (response.status === 401) {
    throw new Error("面板服务的访问令牌已失效（守护进程已重启），请重新打开面板");
  }
  if (!response.ok) throw new Error(`面板服务请求失败（HTTP ${response.status}）`);
  return response;
}

function daemonBridge(token: string): PanelBridge {
  const dark = window.matchMedia("(prefers-color-scheme: dark)");
  const ping = async (): Promise<void> => {
    await post("/api/ping", token, {});
  };
  return {
    ready: ping,
    subscribe: (callback) => {
      dark.addEventListener("change", callback);
      return () => dark.removeEventListener("change", callback);
    },
    get hostContext(): HostContext {
      return { theme: dark.matches ? "dark" : "light", locale: navigator.language };
    },
    callTool: async <T>(name: string, args: Record<string, unknown> = {}) =>
      (await post("/api/tool", token, { name, args })).json() as Promise<ToolResult<T>>,
    onResourceUpdated: () => () => undefined,
    openExternal: async ({ href }) => {
      window.open(href, "_blank", "noopener,noreferrer");
    },
    ping,
  };
}

let cached: PanelBridge | undefined;

export function bridge(): PanelBridge {
  if (cached) return cached;
  if (window.zcode) return (cached = window.zcode);
  const token = readDaemonToken();
  if (!token) throw new Error("window.zcode 不可用：本页面只能在 ZCode 插件视图，或由守护进程的面板地址打开");
  return (cached = daemonBridge(token));
}

/** 调用面板工具；后端抛出的错误统一转成异常（消息为后端原文）。 */
export async function call<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
  const result = await bridge().callTool<T>(name, args);
  if (result.isError) {
    throw new Error(result.content?.[0]?.text || `${name} 调用失败`);
  }
  if (result.structuredContent !== undefined && result.structuredContent !== null) {
    return result.structuredContent;
  }
  const text = result.content?.[0]?.text;
  return (text ? JSON.parse(text) : {}) as T;
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
