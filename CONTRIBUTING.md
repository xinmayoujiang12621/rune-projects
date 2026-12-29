# 开发 Rune Projects

使用 Node.js ≥ 22.13，在仓库根目录执行：

```sh
npm ci
npm run typecheck
npm run build
npm test
npm run preview:panel
npm pack --dry-run
```

- 核心逻辑在 `src/node/core/`，标准 MCP 入口在 `src/node/mcp/`，CLI 为 `src/node/cli.ts`。命令行和 MCP 共用工具及数据层。
- 面板源码在 `src/panel/`。页面由本机守护进程托管，所有工具调用经 `bridge.ts` 到 `/api/tool`。变更交互请补真实浏览器测试，并核对深浅色和窄屏预览。
- 测试与预览使用 `tests/helpers.ts` 的 `useIsolatedDataDirs`。部署使用 `tests/fixtures/fakeGh.mjs`，不得触碰真实数据或打印密钥。
- Windows 集成测试需要能启动、停止独立进程。安装 Chrome 或 Edge 以验证浏览器交互。
- 行为变更同步更新 package.json、package-lock.json、CHANGELOG.md 与安装示例。提交包含最新 dist 的源码。npm 包仅分发运行产物与说明文件。
