# rune-projects

本地项目与微服务托管——一个 [ZCode](https://github.com/zai-org/ZCode) 插件。不启动任何额外的桌面客户端：在 ZCode 的对话里（MCP 工具）和侧边面板（图形界面）管理本地项目、阶段、待办，登记并按依赖拓扑启停微服务与服务组，查看服务日志；服务组绑定 GitHub 仓库后，还能做部署运维——合并分支、触发与查看 Actions、管理环境配置。

| | |
|---|---|
| 形态 | MCP 工具（52 个）+ 侧边导航「项目」图形面板 |
| 运行时依赖 | 无 npm 依赖（`node:sqlite` + 手写 MCP stdio）；部署运维另需本机装有 GitHub CLI |
| 平台 | Windows 一等支持；POSIX 可运行但未做一等测试 |
| 测试 | 101 项（含跨进程集成测试），CI 全绿门禁 |
| 许可 | MIT |

## 它解决什么

跑本地服务（fastapi / react / custom dev server）通常伴随一堆裸命令后台进程：起没起、端口被谁占了、日志在哪、忘没忘停，全靠记。rune-projects 把这些收进一个有纪律的体系：

- **长驻进程先登记再启动**：服务先登记（`register_service` / 目录扫描 `scan_directory`）再启动（`start_service`），禁止裸命令后台拉起——启动、重启、停止全部走插件。
- **依赖拓扑**：`dependsOn` 声明依赖，启动自动先拉起被依赖的服务。
- **进程托管**：每个服务一个脱离会话的监督进程，采集 stdout/stderr、去 ANSI、打时间戳落盘；ZCode 桌面端运行时服务跨会话持久，不会因为对话结束被杀。
- **状态与日志**：running/pid/健康检查/端口占用一目了然；日志按服务落盘，面板与对话里都能看。
- **图形面板**：侧边导航「项目」——项目总览、服务管理（组启停）、日志中心（搜索/自动滚动/清空）、待办、部署运维，深浅主题。
- **部署运维（操作面）**：服务组绑定 GitHub 仓库后，经本机 GitHub CLI 合并分支、按合并链逐段推进、触发与查看 Actions、对照 workflow 检查环境里缺哪些 secrets / variables。写操作默认只预演，确认后才执行。

## 数据位置

数据默认在插件自己的平台数据目录，可整体重定位：

```
<数据根>/
  config.json          可选：{"dataDir": "..."} 重定位整个数据根（优先级低于环境变量）
  data/
    rune-projects.db   SQLite（WAL）：项目、阶段、待办
    project_data/<id>/ microservices.json、service_groups.json（服务组，含部署绑定：仓库、环境→分支、合并链）
  runtime/
    services-runtime.json   运行中服务进程表
    service-logs/<id>.log   服务日志（+ 退出状态）
    launch-endpoint.json    扩展宿主拉起端点
  workspace/           未设置目录的项目的默认工作区
```

数据根的解析顺序：环境变量 `RUNE_PROJECTS_DATA_DIR` > `config.json` 的 `dataDir` > 平台默认（Windows `%APPDATA%\rune-projects`，macOS `~/Library/Application Support/rune-projects`，Linux `${XDG_DATA_HOME:-~/.local/share}/rune-projects`）。

## 安装

1. ZCode 打开 **插件市场 → 添加 → 添加插件市场**，粘贴本仓库地址（`https://github.com/xinmayoujiang12621/rune-projects`，支持 GitHub 仓库 / Git URL / 本地目录三种源）。
2. 在 **个人 → 本市场 → Rune 项目** 点安装；之后可在 **设置 → 插件** 管理。
3. 新建任务，发送：

   > 看一下「demo」项目各服务的运行状态，再启动 xxx-backend，确认起来后把最近的日志贴给我。

   预期：agent 调 `service_statuses` → `start_service` → `service_statuses` / `service_logs`，回报运行状态与日志尾部；侧边导航出现「项目」入口。

前提：PATH 上有 Node ≥ 22.13（MCP 服务由 `node` 启动）。

部署运维另需本机安装 [GitHub CLI](https://cli.github.com) 并已执行 `gh auth login`（需要 `repo` 权限；读写 workflow 文件还需要 `workflow`）。没装不影响其余功能，调用部署工具时会提示安装。

## MCP 工具一览

| 分组 | 工具 |
|---|---|
| 自检 | `status` |
| 项目 | `list_projects` `create_project` `update_project` `delete_project` `project_workspace_path` |
| 阶段 | `list_phase_records` `transition_phase` `update_phase_record` |
| 待办 | `list_todos` `create_todo` `update_todo` `delete_todo` |
| 服务定义 | `list_services`（env 默认打码）`register_service` `update_service` `delete_service` `import_services` |
| 探测 | `detect_project` `scan_directory` |
| 启停 | `start_service`（force 缺省 true，端口占用默认接管）`stop_service` `restart_service` `start_all_services` `stop_all_services` |
| 状态日志 | `service_statuses` `service_logs` `clear_service_logs` |
| 服务组 | `list_service_groups` `create_service_group` `update_service_group` `delete_service_group` `start_service_group` `stop_service_group` `restart_service_group` |
| 部署运维 | `deploy_overview` `deploy_branches` `deploy_compare` `deploy_merge` `deploy_create_branch` `deploy_workflows` `deploy_workflow_inputs` `deploy_dispatch` `deploy_runs` `deploy_run` `deploy_run_logs` `deploy_cancel_run` `deploy_rerun` `deploy_environments` `deploy_secrets` `deploy_variables` `deploy_config_check` |

`project` / `service` / `group` 参数可填 id 或名称。工作流细节见 [`skills/rune-projects/SKILL.md`](plugins/rune-projects/skills/rune-projects/SKILL.md)。

## 部署运维

一个服务组对应一个 GitHub 仓库。给服务组填上仓库地址（`repoUrl`，`owner/repo` 或 GitHub 链接），再按需配置环境→分支（`environments`）与合并链（`deploy.mergeChain`，如 `dev → dev-deploy-to-test → deploy`），面板的「部署」标签页和 `deploy_*` 工具就有了操作对象。

- **分支**：对比两个分支的领先/落后与提交列表；合并时能快进就快进，否则生成合并提交。合并链上的每一段都能单独推进。
- **运行**：列出 Actions 运行记录，查看作业、步骤和日志，手动触发（自动读取 workflow 的输入定义）、取消、重跑。
- **环境**：列出、新建、删除 GitHub Environment，管理其 secrets 与 variables；「检查配置」解析部署 workflow 引用了哪些 secrets / variables，给出缺失项。
- **安全默认值**：合并、建分支、触发、取消、重跑、改环境配置这些写操作，工具默认**只预演**并返回将要执行的计划，传 `confirm=true` 才真正执行——合并到部署分支就是上生产。secret 的值只经 stdin 交给 `gh` 加密，不出现在命令行、工具输出和落盘数据里。
- **不做什么**：值守类能力（接收 webhook、轮询并告警）需要常驻的公网服务，不在本插件内；各类凭据注入（镜像仓库、部署服务器、配置中心）属于私有基础设施，由 agent 自行串联完成。

## 更新插件

改源码 → `npm run build && npm test` → bump [`plugin.json`](plugins/rune-projects/.zcode-plugin/plugin.json) 与 [`marketplace.json`](marketplace.json) 版本并更新 [CHANGELOG](CHANGELOG.md) → 提交。然后：插件市场齿轮 **市场源 → 刷新该市场**，**个人** 里打开插件详情点 **更新**，重开任务验证。

## 开发

```bash
npm install
npm run typecheck      # tsc 两套配置（Node 侧 / 面板侧）
npm run build          # esbuild：dist/{mcp,supervisor,extension-main}.cjs + 内联脚本样式的 dist/panel.html
npm test               # node:test，数据目录自动重定向到临时目录；部署运维走假 gh，不访问 GitHub
npm run preview:panel  # 可选：先 build；隔离数据 + 假 gh + 无头 Chrome 给面板截图到 %TEMP%\rp-preview
```

`dist/` 随源码一起提交——安装是把插件目录原样拷贝，不在用户机器上构建。

```
marketplace.json            本地市场清单（市场名 dev-rune-plugins）
plugins/rune-projects/
  .zcode-plugin/plugin.json 清单：MCP + 技能 + 扩展（「项目」视图与导航入口）
  .mcp.json                 MCP 服务声明（stdio，node dist/mcp.cjs）
  skills/rune-projects/     agent 工作流说明
  src/node/                 core/（数据、项目、服务、进程管理；部署运维的 gh 封装与 workflow 解析）mcp/（工具与 stdio 服务）extension.ts（视图 + 拉起桥）supervisor.ts
  src/panel/                自包含 HTML 面板（构建时脚本样式内联）
  tests/                    单测 + 跨进程集成测试（fixtures/fakeGh.mjs 是假 gh）
  dist/                     构建产物
scripts/                    build / test / preview-panel
```

### 架构要点

- **进程模型**：MCP 进程是会话级的（Windows 上处于 KILL_ON_JOB_CLOSE 的 Job 内，派生进程随会话回收）；每个服务一个脱离进程树的监督进程（`--detach` 中介二次 spawn）。持久拉起走扩展宿主：激活时开 127.0.0.1 回环端点，MCP 发现端点在世就委托过去，否则退回本进程拉起（随会话回收）。
- **扩展宿主内** `process.execPath` 是 Electron 可执行文件，拉监督进程必须带 `ELECTRON_RUN_AS_NODE=1`；监督进程再把这个变量从服务环境里去掉。
- **并发**：服务定义 JSON 的「读→改→写」全程持跨进程文件锁（`<file>.lock/owner-*.json` 原子独占）；运行时进程表以磁盘文件为事实源，pid 存活探测推导状态。
- **部署运维**：不内置 GitHub 客户端，每次调用起一个短命的 `gh` 子进程（鉴权、分页、secret 加密都交给它）；插件不持有凭据、不落盘任何 GitHub 侧数据。面板不直接访问 GitHub，全部经面板工具走 Node 侧。
- 完整不变量见 [`AGENTS.md`](AGENTS.md)。

## License

[MIT](LICENSE)
