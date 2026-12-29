# Changelog

Rune Projects 遵循语义化版本；数据层变更（路径/文件名）在 0.x 阶段视为破坏性变更，升级前请看本文件。

## 0.5.1 - 2026-12-29

- Windows 受限环境下，缩短读取注册表的等待时间，为守护进程启动留出时间。系统命令解释器路径缺失时按系统目录补齐。集成测试仅报告失败类别。

## 0.5.0 - 2026-12-29

- 独立发行 Rune Projects。移除 IDE 市场、插件清单、技能和扩展视图。原有用户请停用旧插件并注册 `rune mcp` 或 `node <绝对路径>/dist/mcp.cjs`。
- 两个 MCP 入口统一提供 46 个工具，包含 `open_panel`。保留独立 CLI、浏览器面板、服务监督与本地数据，不需要迁移项目配置。
- 启动委托失败直接报错。Windows 宿主若强制回收整个 Job，请在独立终端预先运行 `rune open` 并保持面板开启。
- 所有浏览器交互测试与预览使用真实守护进程和隔离数据。

## 0.4.0 - 2026-12-29

- 新增独立命令行 rune，可打开面板、查看项目与状态、启停项目或单个服务、读取服务日志。启动默认不抢占端口，停止必须指定项目。
- 新增 Codex 本地市场、插件清单和 stdio MCP 入口。与 Cursor 共用守护进程模式，ZCode 默认入口保留 45 个工具。沿用原有数据根，无需迁移。

## 0.3.16 - 2026-12-22

### Added（Cursor 支持：守护进程 + 浏览器面板）

- 插件可在 Cursor（Grok Build）里安装使用：新增 Cursor 原生清单 `.cursor-plugin/plugin.json` 与 `mcp.json`，仓库根新增 Cursor 市场清单 `.cursor-plugin/marketplace.json`——在 Cursor「自定义 → 插件 → 添加市场」里填本仓库地址即可安装；把 `plugins/rune-projects` 拷进 `~/.cursor/plugins/local/` 可本地试用。ZCode 侧的清单与 `.mcp.json` 不变，ZCode 下的行为与文案没有任何变化。
- 守护进程（`dist/daemon.cjs`）：Cursor 没有扩展宿主，长驻服务的拉起端点与面板改由它承载。首次需要时由 MCP 经 `--detach` 中介自动拉起、脱离 Cursor 的进程树，关闭 Cursor 后服务继续运行；同一数据根只跑一个实例，15 分钟没有请求自行退出（运行中的服务由各自的监督进程托管，不受影响）。
- 拉起端点的属主仲裁：共享端点文件登记当前属主（扩展宿主或守护进程），后来者不抢占活着的属主，对方退出后由仍在的一方接管——ZCode 与 Cursor 同时在用时也只有一个拉起方，两边看到的是同一批服务；守护进程空闲退出后，ZCode 桌面端的扩展宿主会在 2 秒内接管回去。
- 浏览器面板：守护进程在 127.0.0.1 上托管同一份 `dist/panel.html`，经 `/api/tool` 调面板工具，主题跟随系统明暗。Cursor 里用新工具 `open_panel` 打开（守护进程没在跑时自动拉起，浏览器打不开时返回地址）；守护进程模式下 `status` 多一个 `panelUrl`。
- Cursor 给 stdio MCP 子进程的环境变量是白名单制的（没有 `HTTP_PROXY`、`JAVA_HOME` 这类变量）。守护进程在脱离前按登录时的装配顺序补全用户环境（Windows 读注册表，Linux 沿父进程链回溯；继承到的值优先），经它启动的服务拿到的环境与 ZCode 桌面端拉起的一致。macOS 原样继承。

### Changed

- 面板桥接按宿主二选一：有 `window.zcode` 走 ZCode 视图，否则走守护进程的同源 HTTP（访问令牌随页面下发；守护进程退出后页面给出「已断开连接，请重新打开面板」）。浏览器面板只绑 127.0.0.1，页面与接口都校验 Host（防 DNS 重绑定），接口必须带令牌。
- MCP 以 `--daemon` 启动即守护进程模式：没有拉起端点时先自动拉起守护进程再委托，使用约定改为讲守护进程与 `open_panel`，工具表多一个 `open_panel`（46 个）。缺省模式（ZCode）仍是 45 个工具、原文案。
- `npm run preview:panel -- --daemon`：给守护进程托管的面板截图（缺省模式仍是 ZCode 视图预览）。

### 测试

- 新增 `tests/daemon.test.ts`（8 例）：端点属主仲裁、面板接口的令牌与 Host 校验、委托拉起与守护进程死亡后服务存活、单实例、空闲退出、守护进程模式下自动拉起、ZCode 与 Cursor 混用时的属主交接、MCP 守护进程模式，以及按 Cursor 的派生方式（白名单环境、普通 spawn）起 MCP 后强杀宿主、守护进程与服务仍然存活。
- 新增 `tests/panelDaemon.test.ts`：无头 Chrome 加载守护进程托管的真实页面，经 HTTP 桥接启停服务。

## 0.3.15 - 2026-12-22

### Added（服务行「访问」按钮）

- 运行中且配置了端口的服务，操作区第一个按钮是「访问」：点击在浏览器打开 `http://localhost:<端口>/`。前端 dev server（Vite 等）起完不用再手敲地址。未运行或没配端口的服务不显示该按钮。
- 原端口数字徽标（`:19361`）可点击这件事不变，只是之前太隐蔽；现在两者并存，按钮面向显式操作。

## 0.3.14 - 2026-12-16

### Fixed（默认收起不留例外）

- 进入项目时服务组一律默认收起。0.3.13 里项目只有唯一一个分区（如只有「未分组」）时会默认展开，与「默认收起」的预期不符，去掉。
- 编辑服务组后不再自动展开该组：展开只发生在点了头部，或新建的内容（新服务组、新登记/导入的服务）与删组后回到「未分组」的服务需要被看到时。

## 0.3.13 - 2026-12-16

### Added（服务组可收起）

- 「服务管理」里点服务组头部即可收起/展开该组的服务列表（名称旁有箭头，头部上的启动/停止/编辑/删除不触发折叠）。进入项目默认全部收起，只看各组的运行数；项目里只有唯一一个分区（如只有「未分组」）时默认展开，否则页面只剩一条标题。
- 展开状态在面板内存里：轮询重建、切标签页都保留；返回总览再进来回到默认收起。收起的组不渲染服务行。
- 操作结果不被藏起来：新建服务组（含「编入服务组」）、编辑服务组后该组展开；手动登记与扫描导入的新服务落在「未分组」，保存后展开它；删除服务组后服务回到「未分组」并展开。
- 面板交互回归新增折叠用例（`tests/panelFlows.test.ts`）：默认收起、点头部与点名称各切一次、头部操作按钮不触发、重建与切标签页后保留、新建后展开、重进回到默认、唯一分区默认展开且可手动收起。

## 0.3.12 - 2026-12-16

### Fixed（面板一批细节 + 启动命令引号）

- 进入项目详情、切换标签页后内容立即渲染。此前 `render()` 不填充标签页内容，服务列表与日志服务树要等下一次 3 秒轮询才出现——这是「进入详情慢、框架先出列表后到」的真因。
- 详情页轮询只在数据变化时重建头部与列表。此前每 3 秒无条件重建，按钮悬停态被重置、按下的瞬间可能丢点击。
- 日志「自动滚动」只在视图贴着底部时跟随：上翻查看时不再被轮询或新日志拽回底部；重新勾选会先跳到底部。
- 合并链某一环的对比失败（如远端没有这个分支）时直接显示原因，不再永远停在「检查中…」。
- 表单校验提示面向使用者：名称留空提示「服务组名称不能为空」「服务名称不能为空」，custom 类型缺启动命令提示「请填写启动命令」（此前是「参数 name 必填」）。
- Windows 下启动命令含双引号时被弄坏（引号被转义成 `\"`）：带空格的路径、带引号的参数都启动不了。现在整条命令外再包一层引号并由监督进程原样传参。包管理器命令（npm / pnpm / npx / yarn）改写时识别引号；带 `&&`、管道的复合命令交回 shell 执行，不再被拆成参数喂给包管理器。

### Added

- 「未分组」头部新增「编入服务组」：点开即新建服务组并默认勾选未分组的服务。
- 面板交互回归测试 `tests/panelFlows.test.ts` 与脚手架 `tests/panelHarness.ts`（无头 Chrome 经调试协议按真实时间点击构建产物，记录每次面板调用与页面错误）。

### Removed

- 0.3.10 的面板调用耗时诊断（头部徽标悬停提示）：「进入详情慢」的真因已定位并修复，诊断代码撤掉。

## 0.3.11 - 2026-12-16

### Fixed（扫描导入）

- 修复面板「扫描导入」点「导入选中项」报 `Cannot read properties of null (reading 'name')`：勾选框的序号被写成元素上的 JS 属性而非 `data-index` 属性，读取时下标是 NaN，勾选的候选传到后端全是 null。自 12-14 面板初版起这个入口就不可用。
- 根因在 `panel/dom.ts` 的属性分发：带连字符的键（`data-*`、`aria-*`）此前一律当成 JS 属性赋值、静默失效；现按 HTML 属性写入。`aria-modal`、`aria-hidden` 与部署页的 `aria-label` 随之真正生效。
- 新增浏览器驱动的面板回归测试 `tests/panelScanImport.test.ts`：无头 Chrome 加载构建产物真实点击「扫描导入」全流程；找不到 Chrome / Edge 时跳过。

## 0.3.10 - 2026-12-15

### Added（面板调用耗时诊断）

- 面板头部「扩展宿主托管」徽标悬停可看最近面板调用的往返耗时：按工具名聚合出次数/中位/最大，量的是 `callTool` 全程（含 ZCode 宿主分发，服务端自计看不到的那一跳）。用于定位「进入详情慢」这类宿主往返问题；平时不可见，零界面噪音。

## 0.3.9 - 2026-12-15

### Added（端口浏览器快捷访问）

- 「服务管理」卡片与「日志」侧栏的服务端口徽标（`:12307` 等）可点击：经宿主 `openExternal` 在默认浏览器打开 `http://localhost:{port}`，补齐旧 Rune 客户端的浏览器快捷访问体验。

## 0.3.8 - 2026-12-15

### Added（项目可编辑）

- 项目总览卡片新增「编辑项目」按钮：名称/代号/描述/工作目录/分类在面板直接修改，与新建项目共用同一表单（预填当前值），保存后刷新总览。
- `panel_update_project` 从「仅更新工作目录」扩为部分更新：支持 name/code/description/category/color/phaseLabel/rootPath，仅覆盖传入字段，rootPath/code/description 空串表示清除（MCP 侧 `update_project` 早已支持全字段，无改动）。

## 0.3.7 - 2026-12-15

### Removed（待办下线）

- 待办彻底退出插件表面：删除 `list_todos` / `create_todo` / `update_todo` / `delete_todo` 四个 MCP 工具、面板「待办」标签页与项目统计里的待办计数（49 → 45 个工具）。
- `todos` 表与存储层 CRUD 保留（回归能力），不做数据迁移。承接方是 devtools 的待办清单。

## 0.3.6 - 2026-12-15

### Removed（云端概念退场）

- 删除「云端服务组不能在本地删除」守卫：老客户端迁移来的服务组可正常删除与修改。
- 项目与服务组视图不再返回 `source` / `cloudId`；`projects.cloud_id` 列与 `service_groups.json` 旧键保留不动，不做数据迁移。

## 0.3.5 - 2026-12-15

### Removed（阶段体系下线）

- 阶段彻底退出插件表面：删除 `list_phase_records` / `transition_phase` / `update_phase_record` 三个 MCP 工具与面板的「切换阶段」下拉、阶段进度条（52 → 49 个工具）。
- 项目视图不再返回 `phase` / `phaseName` / `nextPhase`；`update_project` 移除 `phase` 参数。期数标签（`phaseLabel`，如「一期」）保留。
- 数据层保留回归能力：`phase` 列与 `phase_records` 表照旧写入，`transitionToPhase` 等存储函数保留；库表不做迁移、不做 DROP。

## 0.3.4 - 2026-12-15

### Added

- 服务组新增 `deploy.analysisBranch`（解析分支）：「检查配置」解析 workflow 用的分支可显式配置，一般填开发分支。解析层级：显式 branch > 环境→分支映射 > 解析分支 > 合并链起点 > 仓库默认分支。面板服务组对话框同步新增「解析分支」字段。

## 0.3.3 - 2026-12-15

### Changed

- 「检查配置」不再要求服务组配置环境→分支：解析分支按 显式 branch > 服务组环境映射 > 合并链起点 > 仓库默认分支 回落，全部缺失才报错；结果新增 `branchSource` 标明来源，面板在回落默认分支时显示「（仓库默认）」。

## 0.3.2 - 2026-12-15

### Fixed

- 面板「复制」按钮在宿主视图未授予剪贴板写权限时（ZCode 视图的默认情况）自动改用 `execCommand` 兜底，不再弹「复制失败：视图未获剪贴板授权」。

## 0.3.1 - 2026-12-15

### Changed

- 项目工作目录（rootPath）改为纯手填字段：不再自动分配 `{数据根}\workspace\<项目名>`，不再写入 `.x9-project` 标记与项目概况 AGENTS.md；`project_workspace_path` 未设置时直接报错。
- 面板「新建项目」新增「工作目录」字段；项目详情页路径旁新增编辑按钮，可随时设置或清空（清空后显示「未设置」）。
- 旧版本自动分配的目录不做迁移：旧路径（含已废弃客户端数据根下的）可在面板里改成真实路径，或用 `update_project` 批量修正。

## 0.3.0 - 2026-12-15

### Added（部署运维）

- 新增部署运维（操作面）：服务组绑定 GitHub 仓库（`repoUrl`）后，经本机 GitHub CLI（`gh`）做分支合并、Actions 触发与查看、Environment 配置管理。17 个 MCP 工具（`deploy_*`）+ 面板「部署」标签页（运行 / 分支 / 环境）。
- 服务组新增 `environments`（环境→分支）与 `deploy`（`workflowFile`、`mergeChain` 合并链）配置；合并链是数据而不是写死的「dev → dev-deploy-to-test → deploy」。
- 写操作（合并、建分支、触发、取消、重跑、改 Environment 配置）默认只预演并返回计划，传 `confirm=true` 才执行；secret 值只经 stdin 交给 `gh` 加密，不出现在命令行、工具输出与落盘数据里。
- `status` 新增 `githubCli`（检测到的 gh 版本）。

### Changed

- `create_service_group` / `update_service_group` 接受 `environments` 与 `deploy`；`repoUrl` 的说明补充了 GitHub 部署用途。

### 前置条件

- 部署运维需要本机安装 GitHub CLI 并已 `gh auth login`；未安装不影响其余功能，调用 `deploy_*` 时会给出安装提示。

## 0.2.0 - 2026-12-14

### Changed（破坏性：数据位置）

- 数据默认位置改为插件自己的平台数据目录：Windows `%APPDATA%\rune-projects`、macOS `~/Library/Application Support/rune-projects`、Linux `${XDG_DATA_HOME:-~/.local/share}/rune-projects`。目录结构：`data/`（SQLite 库 + `project_data/`）、`runtime/`（进程表 + 服务日志 + 拉起端点）、`workspace/`。
- 库文件名 `axin.db` → `rune-projects.db`；运行时进程表 `x9-microservices-runtime.json` → `services-runtime.json`；服务日志目录 `x9-service-logs` → `service-logs`；拉起端点文件 → `launch-endpoint.json`。
- 环境变量 `RUNE_PROJECTS_APP_DATA_DIR` / `RUNE_PROJECTS_CONFIG_DIR` 合并为 `RUNE_PROJECTS_DATA_DIR`；新增数据根下 `config.json` 的 `{"dataDir": "..."}` 重定位（优先级：环境变量 > config.json > 平台默认）。
- 0.1.x 的旧数据不会自动迁移：旧位置（`%APPDATA%\Rune` 与 `~/.rune/.zcode/v2`）需要手动搬移。

### Changed（定位）

- 插件定位改为完全独立；skill 与工具描述同步精简。

### Added

- MIT LICENSE、英文 README、CI（GitHub Actions：typecheck + build + test）、CONTRIBUTING、本 CHANGELOG。

## 0.1.3 - 2026-12-14

- skill 重定位为「本地长驻进程托管标配」（配合全局工作流铁律改指本插件）。

## 0.1.2 - 2026-12-14

- 项目总览卡片新增删除入口（软删除，语义与 `delete_project` 一致）。

## 0.1.1 - 2026-12-14

- 修复停靠右栏宽度下项目头部统计被拆行。

## 0.1.0 - 2026-12-14

- 首个发布：35 个 MCP 工具（项目/阶段/待办/服务/服务组/探测/日志）+「项目」图形面板（服务管理 / 日志中心 / 待办，深浅主题）+ 脱离会话的服务监督进程 + 扩展宿主拉起桥 + 77 项测试。
