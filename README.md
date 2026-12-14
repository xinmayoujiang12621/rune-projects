# rune-plugins

Rune 系 ZCode 插件的源码与本地分发市场。

| 插件 | 说明 |
|---|---|
| [`rune-projects`](plugins/rune-projects) | Rune 客户端「项目」板块的独立实现：不启动 Rune 也能管理本地项目/阶段/待办，登记并按依赖拓扑启停微服务与服务组，看服务日志。MCP 工具 + 侧边导航「项目」图形面板。 |

## rune-projects

### 它解决什么

以前要跑本地服务（fastapi / react / custom），得先打开 Rune 桌面客户端的「项目」页。现在两件事都省掉了：

- **对话里直接管**：ZCode 的 agent 通过 MCP 工具登记、启停服务并查看状态和日志（工作流见 [`skills/rune-projects/SKILL.md`](plugins/rune-projects/skills/rune-projects/SKILL.md)）。
- **图形面板**：ZCode 侧边导航多一个「项目」入口，功能对齐 Rune 客户端的项目页（服务管理 / 日志中心 / 待办，项目阶段流转，服务组启停，目录扫描导入）。

数据与 Rune 客户端**共用同一份文件**（项目库、服务定义、运行时进程表），两边可以同时打开，一边改另一边立即可见。

2026-12-14 起，全局 `AGENTS.md` 的「长驻进程」铁律已从「注册到 Rune 客户端」改为「登记到 rune-projects 插件」——本插件成为本地长驻进程的指定托管路径，不再依赖 Rune 客户端运行。

### 安装（本地市场）

1. ZCode 里打开 **插件市场 → 添加 → 添加插件市场**，粘贴本仓库根目录后点添加。
2. 在 **个人 → dev-rune-plugins → Rune 项目** 点安装。安装后可在 **设置 → 插件** 里管理。
3. 新建一个任务试用，例如：

   > 看一下「丰浩」项目各服务的运行状态，再启动 fenghao-frontend-admin，确认起来后把最近的日志贴给我。

   预期：agent 调 `service_statuses` → `start_service` → `service_statuses` / `service_logs`，回报各服务状态、`fenghao-frontend-admin` 已在 5323 端口运行及日志尾部；侧边导航出现「项目」入口，打开后进入「丰浩」能看到服务管理 / 日志 / 待办三个标签页，服务行显示为运行中。

前提：PATH 上有 Node 22.13 及以上（MCP 服务由 `node` 启动，用到内置的 `node:sqlite`）。

### 更新插件

改源码 → `npm run build && npm test` → 同步 bump [`plugin.json`](plugins/rune-projects/.zcode-plugin/plugin.json) 与 [`marketplace.json`](marketplace.json) 里的版本 → 提交。然后在 ZCode 里：插件市场的齿轮 **市场源 → 刷新该市场**，再到 **个人** 里打开插件详情点 **更新**，新建任务验证。

### 边界

- **持久性看桌面端**：ZCode 桌面端在运行时，服务经扩展宿主拉起，跨会话持久；纯 CLI 会话里启动的服务随会话结束被回收（`status` 工具的 `launcher` 字段标明当前是哪种）。
- **只做本地**：不含云端同步、云端缺陷、Ngrok（依赖 Rune 客户端的加密凭证，纯 Node 读不了）。
- 由 Rune 客户端启动的服务，这里能看状态、能停，但日志在客户端内存里，要看日志需改由本插件启动。

## 开发

```bash
npm install
npm run build        # esbuild：dist/mcp.cjs、supervisor.cjs、extension-main.cjs + 内联脚本样式的 dist/panel.html
npm run typecheck    # tsc 两套配置（Node 侧 / 面板侧）
npm test             # 构建后跑 node:test，数据目录全部重定向到临时目录
npm run preview:panel  # 可选：隔离数据 + 无头 Chrome 给面板截图到 %TEMP%\rp-preview
```

`dist/` 随源码一起提交——安装是把插件目录原样拷贝，不在用户机器上构建。

目录结构：

```
marketplace.json            本地市场清单（市场名 dev-rune-plugins）
plugins/rune-projects/
  .zcode-plugin/plugin.json 清单：MCP + 技能 + 扩展（「项目」视图与导航入口）
  .mcp.json                 MCP 服务声明（stdio，node dist/mcp.cjs）
  skills/rune-projects/     agent 工作流说明
  src/node/                 core/（数据、项目、服务、进程管理）mcp/（工具与 stdio 服务）extension.ts（视图 + 拉起桥）supervisor.ts
  src/panel/                自包含 HTML 面板（构建时脚本样式内联）
  tests/                    单测 + 跨进程集成测试
  dist/                     构建产物
scripts/                    build / test / preview-panel
```

架构要点与不变量见 [`AGENTS.md`](AGENTS.md)。
