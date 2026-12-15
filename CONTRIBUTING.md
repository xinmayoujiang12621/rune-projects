# Contributing

欢迎 issue 与 PR。语言中文、英文均可。

## 开发环境

- Node ≥ 22.13（用到内置 `node:sqlite`；建议用当前 LTS 的较新补丁版）
- `npm install`
- 部署运维功能在本机运行时需要 [GitHub CLI](https://cli.github.com)（已 `gh auth login`）；跑测试和面板预览不需要——它们走仓库自带的假 gh

## 验收门

提交前必须全过：

```bash
npm run typecheck   # tsc 两套配置（Node 侧 / 面板侧）
npm run build       # esbuild 产物必须随源码提交（安装即拷贝，不在用户机器上构建）
npm test            # node:test；数据目录自动重定向到临时目录，部署运维走假 gh、不访问 GitHub
```

## 约定

- 严格 TypeScript（`noUnusedLocals` / `noUnusedParameters`）；未明确要求不加注释。
- 测试与预览一律走 `RUNE_PROJECTS_DATA_DIR` 重定向到临时目录，**绝不读写平台默认数据目录下的真实数据**。
- 面板是一整个自包含 HTML（脚本样式构建时内联，CSP `connect-src 'none'`）：面板只能通过 `window.zcode.callTool` 与后端通信，不得自行发请求。
- MCP 日志只写 stderr（stdout 是协议通道）；请求按到达顺序串行处理。
- 改面板后先 `npm run build` 再跑 `npm run preview:panel` 截图（预览不负责构建），深浅主题与窄屏各看一眼。
- 部署运维的写工具默认只预演、`confirm=true` 才执行；secret 值只经 stdin 传给 `gh`。新增写工具沿用这个约定。
- commit 按主题拆分，提交信息写清范围；PR 保持小而完整。
