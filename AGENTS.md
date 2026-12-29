# Agent Rules

本仓库是 Rune Projects 独立本地项目与微服务管理工具，提供标准 stdio MCP、命令行与守护进程托管的 Web 面板。

## 构建与验收门

- Node ≥ 22.13（用到内置 `node:sqlite`）。改完要 `npm run typecheck && npm run build && npm test` 全过。
- `dist/` 随源码提交。运行产物与 npm 分发包均通过根 package.json 声明。行为变更同步更新 package.json、package-lock.json、安装示例与 CHANGELOG.md。
- `rune mcp` 与 `node dist/mcp.cjs` 必须暴露同一套工具，无需为单个 IDE 打包。

## 数据层（最重要）

数据根解析顺序：环境变量 `RUNE_PROJECTS_DATA_DIR` > 平台默认根下 `config.json` 的 `{"dataDir": "..."}` > 平台默认根（Windows `%APPDATA%\rune-projects`，macOS `~/Library/Application Support/rune-projects`，Linux `${XDG_DATA_HOME:-~/.local/share}/rune-projects`）。config.json 只在平台默认根找一处（重定位后的新根不再级联读，防链式跳转）。

| 位置（相对数据根） | 内容 |
|---|---|
| `data\rune-projects.db` | SQLite（WAL）：projects / todos / phase_records 等，`_migrations` 表存历史迁移标记 |
| `data\project_data\{projectId}\` | `microservices.json`、`service_groups.json`（tmp + rename 原子写，跨进程文件锁） |
| `runtime\services-runtime.json` | 运行时进程表 `{services:{id:{pid,ownerPid,startedAt,serviceId,projectId}}}` |
| `runtime\service-logs\` | 服务日志（去 ANSI、带时间戳）与退出状态文件 |
| `runtime\launch-endpoint.json` | 拉起桥端点（pid / port / token / owner）：属主为守护进程（`daemon`），兼容旧版 extension-host |
| `runtime\daemon.json` | 守护进程登记（pid / port / token）；守护进程没在跑时不存在，读到死 pid 一律按「没在跑」处理 |
| `runtime\daemon.log` | 守护进程启动/退出与异常（脱离会话后没有 stderr 可写） |

- 跨进程文件锁协议：`<文件>.lock/owner-<pid>-<ts>-<rand>.json`（原子独占创建）。对同一份数据文件的所有进程必须用同一协议，否则互斥失效。
- 本工具写的运行时记录 `ownerPid === pid`（监督进程自持），孤儿记录清理不会误杀在跑服务；不要改成由 MCP / 扩展进程持有。
- 阶段体系已于 2026-12-15 下线（面板与 MCP 工具不再暴露）；数据层保留回归能力：`phase` 列与 `phase_records` 表照旧写入（`core/phases.ts`、`core/projects.ts` 的 `transitionToPhase` / `listPhaseRecords` / `updatePhaseRecord`），`core/store.ts` 的 `LEGACY_COVERED_MIGRATIONS` 是「早期实现已应用」的替身标记；新增 schema 变更只考虑本工具自己的建库路径即可。
- 待办已于 2026-12-15 下线（MCP 工具与面板标签全删，承接方是 devtools 待办清单）；`todos` 表与存储层 CRUD 保留回归能力。
- 老客户端「云端同步」的概念已于 2026-12-15 退出视图：项目不再返回 `source`/`cloudId`，服务组不再返回 `cloudId`，「云端服务组不能在本地删除」守卫已删。`projects.cloud_id` 列（含索引）与 `service_groups.json` 里的旧键保留不动，不迁移不破坏。
- 测试与预览一律经 `tests/helpers.ts` 的 `useIsolatedDataDirs`（即 `RUNE_PROJECTS_DATA_DIR`）把数据根重定向到临时目录，**绝不读写平台默认数据目录下的真实数据**。
- `microservices.json` 的 env 里有真实密钥：`list_services` 默认打码，任何输出、日志、测试都不得回显 env 值。

## 进程模型

- MCP 进程是会话级的，在 Windows 上处于 KILL_ON_JOB_CLOSE 的 Job 内，它派生的任何进程都随会话被回收——长驻服务不能由 MCP 直接持有。
- 每个服务一个脱离进程树的监督进程（`dist/supervisor.cjs`，经 `--detach` 中介二次 spawn）：采集 stdout/stderr，去 ANSI、打时间戳后追加到日志文件；服务退出时写退出状态并清掉运行时记录。
- 启动请求由守护进程处理。读取旧版端点时保留 `extension-host` 兼容性，已有活着的属主就不抢占。MCP 或 CLI 委托失败要报错。Windows 宿主若强制关闭整个 Job，需先从独立终端运行 `rune open` 并保持面板打开。
- **守护进程单实例、空闲自退**：`runtime/daemon.json` 在文件锁内认领，发现活着的实例即退出；默认 15 分钟没有请求自行退出（`RUNE_PROJECTS_DAEMON_IDLE_MS` 可调，测试用），运行中的服务由各自的监督进程托管、不受影响；面板开着时每 45 秒 ping 一次保活。
- 部分 Agent 仅传入白名单环境变量。守护进程的中介经 core/userEnv.ts 补全用户环境，继承到的值优先。服务不能继承 ELECTRON_RUN_AS_NODE。
- 启动配置文件（`.*.launch.json`）由监督进程读取后自删；拉起方只在中介进程启动失败时清理。
- Windows 下非 PowerShell 的自定义/前端服务经 `cmd.exe /d /s /c "<整条命令>"` 拉起，并带 `BuiltCommand.verbatimArgs` 让监督进程原样传参：否则命令里的双引号会被转义成 `\"`，带空格的路径、带引号的参数都启动不了。

## 部署运维（GitHub）

- **绑定在服务组上，一组一仓**：`repoUrl`（owner/repo 或 GitHub 链接）解析出 owner/name；「检查配置」的解析分支按 显式 branch > `environments` 环境映射 > `deploy.analysisBranch` > `deploy.mergeChain` 起点 > 仓库默认分支 回落，不因缺配置报错；`deploy.workflowFile` 是部署 workflow 路径。不要再引入项目级的第二套仓库绑定。
- **只经本机 `gh` 子进程访问 GitHub**（`core/gh.ts`）：不内置 GitHub 客户端、不持有凭据、不落盘任何 GitHub 侧数据。鉴权、分页、secret 的公钥加密全部交给 gh。
- **写操作默认预演**：`deploy_*` 的合并、建分支、触发、取消、重跑、改 Environment 配置，不带 `confirm=true` 时只返回计划（`dryRun: true`），任何写调用都不得发出。新增写工具必须沿用这个约定；面板侧由 `confirmDialog` 把关（`panel_deploy` 一律真实执行）。
- **secret 值只走 stdin**：`gh secret set` 的值经 `runGh({ stdin })` 传入，不进 `args`、不进返回值、不进日志。任何输出、测试都不得断言或回显 secret 的值。
- **响应形状以真实接口为准，别凭印象写**：`repos/{o}/{r}/branches` 直接返回数组；gh 的报错有新旧两种格式（`gh: HTTP 404: X (https://…)` 与 `gh: X (HTTP 404)`），`translateGhFailure` 两种都要认，并去掉 execFile 回显的 `Command failed:` 行。分支名在路径里保持斜杠原样（只编码其余字符）。
- **测试与预览不访问 GitHub**：`tests/fixtures/fakeGh.mjs` 是假 gh，经环境变量 `RUNE_PROJECTS_GH_CMD`（形如 `"<node>" "<fakeGh.mjs>"`）注入；它把每次调用的参数与 stdin 追加到 `FAKE_GH_LOG`，测试据此断言「预演不写、确认才写」。假 gh 的响应形状必须跟真实接口一致。改完部署相关代码，用构建产物对一个真实仓库做一次**只读**冒烟（`deploy_overview` / `deploy_runs` / `deploy_run_logs`，不传 `confirm`）。
- **workflow 解析是行扫描不是完整 YAML**（`core/workflow.ts`）：`parseWorkflowConfig` 认 GitHub Actions 里 environment 表达式、`secrets.` / `vars.` 引用、matrix case 分支这些常见写法；`parseWorkflowDispatchInputs` 只解析顶层 `on:` 块（极简 YAML 子集）。不要引入 npm 的 YAML 库，遇到不认的写法就先补用例再扩。
- **值守不在本工具**：webhook 感知、轮询、告警需要常驻公网服务，留在云端；镜像仓库 / 部署服务器 / 配置中心的凭据注入属私有基础设施，不做进开源插件。

## 面板（src/panel）

- 面板是自包含 HTML（dist/panel.html），脚本与样式构建时内联。所有请求经 src/panel/bridge.ts，通过同源 /api/tool 调用 src/node/panelTools.ts。访问令牌从 meta 标签读取，保活走 /api/ping。panel_* 不向 MCP 暴露。用户数据一律经 textContent 写入 DOM。
- **浏览器面板的安全边界**：守护进程只绑 127.0.0.1 随机端口；页面与所有接口都校验 Host 必须是指向自己的回环地址（防 DNS 重绑定）；`/api/*` 必须带 bearer token（令牌只随页面下发，不进 URL）；响应带 CSP（`connect-src 'self'`）。放宽任何一条前先想清楚跨站页面能借浏览器对本机做什么。
- 「部署」标签页（`panel/deploy.ts`）不直接访问 GitHub，全部经 `panel_deploy`；写操作先 `confirmDialog`。GitHub 数据按需加载，只在有进行中的运行时轮询（5s），离开标签页时 `dispose()` 停表。
- 改面板后跑 `npm run preview:panel`，截图核对深浅两套主题与窄屏布局。
- 改了面板的交互行为（按钮、对话框、轮询、滚动）就给 `tests/panelFlows.test.ts` 补用例：`tests/panelHarness.ts` 用无头 Chrome 经调试协议按真实时间点击构建产物，并记录每次面板调用与页面错误；找不到 Chrome / Edge 时跳过。`startPanel()` 走真实的守护进程与 HTTP 桥接（`tests/panelDaemon.test.ts`）。截图核对看不出「点了没反应」这类问题。
- 标签页内容一律在各自的 `update()` 里填充，`render()` 末尾会调一次；轮询（`refreshDetail`）只在数据变化时才重建，别在别处再整页重绘。
- 服务组默认收起，展开状态记在 `state.expanded`（进项目时重置为一律收起，不加「只有一个分区」之类的例外）：点头部就地切换、不重建列表，收起的组不渲染服务行。新建内容（服务组、登记/导入的服务）与删组后回到「未分组」的服务要展开所在分区（`refreshExpanded`），否则会被收起藏起来；编辑不改变展开状态。

## 约定

- 严格 TypeScript（`noUnusedLocals` / `noUnusedParameters`）；未明确要求不加注释；错误信息面向使用者，用中文。
- `node:sqlite` 用运行时拼出的 specifier 动态 import（防止打包器改写成裸包名），不要改成静态 import。
- MCP 请求按到达顺序串行处理，日志只写 stderr（stdout 是协议通道）。
- Windows 一等支持，POSIX 未做一等测试：涉及脱离进程、注册表补环境这类平台相关行为，用例按 `process.platform !== "win32"` 跳过并写明原因。
