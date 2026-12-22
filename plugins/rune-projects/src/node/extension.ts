import { ENDPOINT_CLAIM_INTERVAL_MS, startLaunchServer, type LaunchServer } from "./core/launchBridge.ts";
import { launchLocalSupervisor } from "./core/services.ts";
import { createPanelTools, type ViewTool } from "./panelTools.ts";

/**
 * ZCode 桌面端扩展入口：在主导航贡献「项目」视图，并为视图提供面板工具。
 * 扩展宿主是独立于会话的常驻 Node 进程，因此这里同时承载「拉起端点」——
 * 会话级 MCP 进程把启动服务委托到这里，服务才能跨会话持久运行。
 */

export interface ExtensionView {
  notify(uri: string): void;
  onDidClose(fn: () => void): unknown;
}

export interface ViewDefinition {
  entry: string;
  onDidOpen?: (view: ExtensionView) => void;
  tools?: Record<string, ViewTool>;
}

export interface ExtensionContext {
  extension: { id: string; version: string; path: string; dataPath: string };
  log: { info(...args: unknown[]): void; warn(...args: unknown[]): void; error(...args: unknown[]): void };
  views: {
    register(id: string, definition: ViewDefinition): unknown;
    open(id: string, scope?: string): Promise<void>;
  };
}

let launchServer: LaunchServer | null = null;
let reclaimTimer: NodeJS.Timeout | undefined;

export async function activate(ctx: ExtensionContext): Promise<void> {
  ctx.log.info("rune-projects: activating");
  const server = await startLaunchServer((config) => launchLocalSupervisor(config), { owner: "extension-host" });
  launchServer = server;
  ctx.log.info(
    server.claimed()
      ? `rune-projects: launch endpoint ready on 127.0.0.1:${server.endpoint.port} (pid ${process.pid})`
      : "rune-projects: launch endpoint already held by a running daemon; deferring to it",
  );
  // 端点被守护进程持有时不去抢；守护进程（空闲）退出后在这里接管回来，ZCode 侧启动的服务才不会退回随会话回收
  reclaimTimer = setInterval(() => {
    if (!server.claimed()) void server.claim().catch(() => undefined);
  }, ENDPOINT_CLAIM_INTERVAL_MS);
  ctx.views.register("projects", {
    entry: "./dist/panel.html",
    tools: createPanelTools(),
  });
}

export async function deactivate(): Promise<void> {
  clearInterval(reclaimTimer);
  reclaimTimer = undefined;
  const server = launchServer;
  launchServer = null;
  await server?.close();
}
