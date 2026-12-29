export interface ToolResult<T = unknown> {
  content?: Array<{ type: string; text: string }>;
  structuredContent?: T;
  isError?: boolean;
}

export interface PanelBridge {
  ready(): Promise<void>;
  subscribe(callback: () => void): () => void;
  readonly theme: "dark" | "light";
  callTool<T = unknown>(name: string, args?: Record<string, unknown>): Promise<ToolResult<T>>;
  openExternal(input: { href: string }): Promise<void>;
  /** 守护进程模式的保活：面板开着时定期调用，守护进程才不会按空闲退出。 */
  ping?(): Promise<void>;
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
    get theme() {
      return dark.matches ? "dark" : "light";
    },
    callTool: async <T>(name: string, args: Record<string, unknown> = {}) =>
      (await post("/api/tool", token, { name, args })).json() as Promise<ToolResult<T>>,
    openExternal: async ({ href }) => {
      window.open(href, "_blank", "noopener,noreferrer");
    },
    ping,
  };
}

let cached: PanelBridge | undefined;

export function bridge(): PanelBridge {
  if (cached) return cached;
  const token = readDaemonToken();
  if (!token) throw new Error("面板缺少访问令牌，请通过 rune open 或 open_panel 打开。");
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
