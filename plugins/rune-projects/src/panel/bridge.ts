/**
 * 视图 ↔ 扩展宿主的桥接。ZCode 在视图页面注入 window.zcode（CSP 禁止 fetch，
 * 所有读写都经 callTool 走扩展后端的「面板工具」）。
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

export interface ZcodeBridge {
  ready(): Promise<void>;
  subscribe(callback: () => void): () => void;
  hostContext?: HostContext;
  callTool<T = unknown>(name: string, args?: Record<string, unknown>): Promise<ToolResult<T>>;
  onResourceUpdated(callback: (uri: string) => void): () => void;
  openExternal(input: { href: string }): Promise<void>;
}

declare global {
  interface Window {
    zcode?: ZcodeBridge;
  }
}

export function bridge(): ZcodeBridge {
  if (!window.zcode) {
    throw new Error("window.zcode 不可用：本页面只能在 ZCode 插件视图中运行");
  }
  return window.zcode;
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
