# Agent Rules

本仓库是 Rune 系 ZCode 插件的源码与本地市场。目前只有 `plugins/rune-projects`：本地项目与微服务托管插件（源自 Rune 桌面客户端「项目」板块的独立移植，0.2.0 起彻底独立运行，不再读写该客户端的任何数据）。

## 构建与验收门

- Node ≥ 22.13（用到内置 `node:sqlite`）。改完要 `npm run typecheck && npm run build && npm test` 全过。
- `dist/` 必须随源码一起提交：ZCode 安装是把插件目录原样拷贝，不在用户机器上构建。
- 改了插件行为就 bump 版本：`plugins/rune-projects/.zcode-plugin/plugin.json` 与根 `marketplace.json` 同批改，并更新 `CHANGELOG.md`（ZCode 按清单里的 semver 判断有无更新）。

## 数据层（最重要）

数据根解析顺序：环境变量 `RUNE_PROJECTS_DATA_DIR` > 平台默认根下 `config.json` 的 `{"dataDir": "..."}` > 平台默认根（Windows `%APPDATA%\rune-projects`，macOS `~/Library/Application Support/rune-projects`，Linux `${XDG_DATA_HOME:-~/.local/share}/rune-projects`）。config.json 只在平台默认根找一处（重定位后的新根不再级联读，防链式跳转）。

| 位置（相对数据根） | 内容 |
|---|---|
| `data\rune-projects.db` | SQLite（WAL）：projects / todos / phase_records 等，`_migrations` 表存历史迁移标记 |
| `data\project_data\{projectId}\` | `microservices.json`、`service_groups.json`（tmp + rename 原子写，跨进程文件锁） |
| `runtime\services-runtime.json` | 运行时进程表 `{services:{id:{pid,ownerPid,startedAt,serviceId,projectId}}}` |
| `runtime\service-logs\` | 服务日志（去 ANSI、带时间戳）与退出状态文件 |
| `runtime\launch-endpoint.json` | 拉起桥端点（pid / port / token） |
| `workspace\` | 未设置目录的项目的默认工作区 |

- 跨进程文件锁协议：`<文件>.lock/owner-<pid>-<ts>-<rand>.json`（原子独占创建）。对同一份数据文件的所有进程必须用同一协议，源自 Rune 桌面客户端（未开源，历史共存用）的实现；历史版本（≤0.1.3）曾直接共用其数据目录——再次引入共用场景时先核对协议。
- 本插件写的运行时记录 `ownerPid === pid`（监督进程自持），孤儿记录清理不会误杀在跑服务；不要改成由 MCP / 扩展进程持有。
- 阶段记录按早期版本的 9 阶段存储，对外归并为 4 段（`core/phases.ts`）。`core/store.ts` 的 `LEGACY_COVERED_MIGRATIONS` 是「早期实现已应用」的替身标记；新增 schema 变更只考虑本插件自己的建库路径即可。
- 测试与预览一律经 `tests/helpers.ts` 的 `useIsolatedDataDirs`（即 `RUNE_PROJECTS_DATA_DIR`）把数据根重定向到临时目录，**绝不读写平台默认数据目录下的真实数据**。
- `microservices.json` 的 env 里有真实密钥：`list_services` 默认打码，任何输出、日志、测试都不得回显 env 值。

## 进程模型

- MCP 进程是会话级的，在 Windows 上处于 KILL_ON_JOB_CLOSE 的 Job 内，它派生的任何进程都随会话被回收——长驻服务不能由 MCP 直接持有。
- 每个服务一个脱离进程树的监督进程（`dist/supervisor.cjs`，经 `--detach` 中介二次 spawn）：采集 stdout/stderr，去 ANSI、打时间戳后追加到日志文件；服务退出时写退出状态并清掉运行时记录。
- 持久拉起走扩展宿主：`src/node/extension.ts` 激活时在 127.0.0.1 起回环 HTTP（bearer token 存 `runtime/launch-endpoint.json`）；`core/services.ts` 的 `launchServiceSupervisor` 发现端点在世就委托过去，否则退回本进程拉起（随会话回收）。
- 扩展宿主里 `process.execPath` 是 `ZCode.exe`，拉监督进程必须带 `ELECTRON_RUN_AS_NODE=1`；监督进程再把这个变量从服务的环境里去掉。
- 启动配置文件（`.*.launch.json`）由监督进程读取后自删；拉起方只在中介进程启动失败时清理。

## 面板（src/panel）

- ZCode 视图是一整个自包含 HTML：只有入口文件会被加载，脚本与样式必须在构建时内联；CSP 为 `connect-src 'none'`，面板不得自己发网络请求。
- 面板 ↔ 后端只走 `window.zcode.callTool(name, args)` 调 `panel_*` 工具；用户数据一律经 textContent 写入 DOM。
- 改面板后跑 `npm run preview:panel`，截图核对深浅两套主题与窄屏布局。

## 约定

- 严格 TypeScript（`noUnusedLocals` / `noUnusedParameters`）；未明确要求不加注释；错误信息面向使用者，用中文。
- `node:sqlite` 用运行时拼出的 specifier 动态 import（防止打包器改写成裸包名），不要改成静态 import。
- MCP 请求按到达顺序串行处理，日志只写 stderr（stdout 是协议通道）。
