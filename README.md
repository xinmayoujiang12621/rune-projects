# rune-projects

本地项目与微服务托管——一个 [ZCode](https://github.com/zai-org/ZCode) 插件。不启动任何额外的桌面客户端：在 ZCode 的对话里（MCP 工具）和侧边面板（图形界面）管理本地项目、阶段、待办，登记并按依赖拓扑启停微服务与服务组，查看服务日志。

| | |
|---|---|
| 形态 | MCP 工具（35 个）+ 侧边导航「项目」图形面板 |
| 运行时依赖 | 无（`node:sqlite` + 手写 MCP stdio，零 npm 依赖） |
| 平台 | Windows 一等支持；POSIX 可运行但未做一等测试 |
| 测试 | 77 项（含跨进程集成测试），CI 全绿门禁 |
| 许可 | MIT |

> 项目起源：从 Rune 桌面客户端（未开源）的「项目」板块独立移植而来；0.2.0 起彻底独立，不再读写该客户端的任何数据。

## 它解决什么

跑本地服务（fastapi / react / custom dev server）通常伴随一堆裸命令后台进程：起没起、端口被谁占了、日志在哪、忘没忘停，全靠记。rune-projects 把这些收进一个有纪律的体系：

- **长驻进程先登记再启动**：服务先登记（`register_service` / 目录扫描 `scan_directory`）再启动（`start_service`），禁止裸命令后台拉起——启动、重启、停止全部走插件。
- **依赖拓扑**：`dependsOn` 声明依赖，启动自动先拉起被依赖的服务。
- **进程托管**：每个服务一个脱离会话的监督进程，采集 stdout/stderr、去 ANSI、打时间戳落盘；ZCode 桌面端运行时服务跨会话持久，不会因为对话结束被杀。
- **状态与日志**：running/pid/健康检查/端口占用一目了然；日志按服务落盘，面板与对话里都能看。
- **图形面板**：侧边导航「项目」——项目总览、服务管理（组启停）、日志中心（搜索/自动滚动/清空）、待办，深浅主题。

## 数据位置

数据默认在插件自己的平台数据目录，可整体重定位：

```
<数据根>/
  config.json          可选：{"dataDir": "..."} 重定位整个数据根（优先级低于环境变量）
  data/
    rune-projects.db   SQLite（WAL）：项目、阶段、待办
    project_data/<id>/ microservices.json、service_groups.json
  runtime/
    services-runtime.json   运行中服务进程表
    service-logs/<id>.log   服务日志（+ 退出状态）
    launch-endpoint.json    扩展宿主拉起端点
  workspace/           未设置目录的项目的默认工作区
```

数据根的解析顺序：环境变量 `RUNE_PROJECTS_DATA_DIR` > `config.json` 的 `dataDir` > 平台默认（Windows `%APPDATA%\rune-projects`，macOS `~/Library/Application Support/rune-projects`，Linux `${XDG_DATA_HOME:-~/.local/share}/rune-projects`）。

### 从 0.1.x 迁移

0.1.x 把数据放在 Rune 桌面客户端目录（`%APPDATA%\Rune\axin.db`、`%APPDATA%\Rune\project_data\`、`~/.rune/.zcode/v2/`）。0.2.0 起不再读写这些位置，也不会自动迁移；手动搬移：

```bash
# Windows（Git Bash），新目录按上面「数据位置」的默认值
mkdir -p "$APPDATA/rune-projects/data" "$APPDATA/rune-projects/runtime"
cp "$APPDATA/Rune/axin.db" "$APPDATA/rune-projects/data/rune-projects.db"
cp -r "$APPDATA/Rune/project_data" "$APPDATA/rune-projects/data/"
cp "$HOME/.rune/.zcode/v2/x9-microservices-runtime.json" "$APPDATA/rune-projects/runtime/services-runtime.json"
cp -r "$HOME/.rune/.zcode/v2/x9-service-logs" "$APPDATA/rune-projects/runtime/service-logs"
```

搬移前先停掉所有由插件启动、仍在运行的服务（迁移后重启一次，日志会落到新位置）。

## 安装

1. ZCode 打开 **插件市场 → 添加 → 添加插件市场**，粘贴本仓库根目录（本地市场），或你自行分发的位置。
2. 在 **个人 → 本市场 → Rune 项目** 点安装；之后可在 **设置 → 插件** 管理。
3. 新建任务，发送：

   > 看一下「demo」项目各服务的运行状态，再启动 xxx-backend，确认起来后把最近的日志贴给我。

   预期：agent 调 `service_statuses` → `start_service` → `service_statuses` / `service_logs`，回报运行状态与日志尾部；侧边导航出现「项目」入口。

前提：PATH 上有 Node ≥ 22.13（MCP 服务由 `node` 启动）。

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

`project` / `service` / `group` 参数可填 id 或名称。工作流细节见 [`skills/rune-projects/SKILL.md`](plugins/rune-projects/skills/rune-projects/SKILL.md)。

## 更新插件

改源码 → `npm run build && npm test` → bump [`plugin.json`](plugins/rune-projects/.zcode-plugin/plugin.json) 与 [`marketplace.json`](marketplace.json) 版本并更新 [CHANGELOG](CHANGELOG.md) → 提交。然后：插件市场齿轮 **市场源 → 刷新该市场**，**个人** 里打开插件详情点 **更新**，重开任务验证。

## 开发

```bash
npm install
npm run typecheck      # tsc 两套配置（Node 侧 / 面板侧）
npm run build          # esbuild：dist/{mcp,supervisor,extension-main}.cjs + 内联脚本样式的 dist/panel.html
npm test               # node:test，数据目录自动重定向到临时目录
npm run preview:panel  # 可选：隔离数据 + 无头 Chrome 给面板截图到 %TEMP%\rp-preview
```

`dist/` 随源码一起提交——安装是把插件目录原样拷贝，不在用户机器上构建。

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

### 架构要点

- **进程模型**：MCP 进程是会话级的（Windows 上处于 KILL_ON_JOB_CLOSE 的 Job 内，派生进程随会话回收）；每个服务一个脱离进程树的监督进程（`--detach` 中介二次 spawn）。持久拉起走扩展宿主：激活时开 127.0.0.1 回环端点，MCP 发现端点在世就委托过去，否则退回本进程拉起（随会话回收）。
- **扩展宿主内** `process.execPath` 是 Electron 可执行文件，拉监督进程必须带 `ELECTRON_RUN_AS_NODE=1`；监督进程再把这个变量从服务环境里去掉。
- **并发**：服务定义 JSON 的「读→改→写」全程持跨进程文件锁（`<file>.lock/owner-*.json` 原子独占）；运行时进程表以磁盘文件为事实源，pid 存活探测推导状态。
- 完整不变量见 [`AGENTS.md`](AGENTS.md)。

## License

[MIT](LICENSE)
