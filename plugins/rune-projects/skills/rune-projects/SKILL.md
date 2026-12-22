---
name: rune-projects
description: 本地长驻进程的托管标配（全局 AGENTS.md「长驻进程」铁律的指定路径）——rune-projects MCP 工具管理本地项目，微服务与服务组的登记、按依赖拓扑启停、状态与日志查看；并经本机 GitHub CLI 做部署运维（分支合并、Actions、环境配置）。数据默认在平台数据目录（Windows 为 %APPDATA%\rune-projects）。
triggers:
  - 启动/停止/重启本地微服务、服务组，看本地服务日志
  - 查询本地项目、微服务运行状态、端口被谁占用
  - 新建或登记项目
  - 扫描目录批量登记服务
  - 打开项目管理的图形面板（Cursor 里是浏览器面板）
  - 把开发分支合并到部署分支、触发或查看 GitHub Actions 运行、管理 GitHub 环境的 secrets / variables、检查部署配置缺什么
---

# rune-projects — 本地项目与微服务托管

本地长驻进程的托管标配（2026-12-14 起，全局 AGENTS.md「长驻进程必须先登记到 rune-projects 插件再启动」铁律的指定路径）。ZCode 里是插件（MCP 服务名 `rune-projects`，工具名带 `mcp__plugin_rune-projects_rune-projects__` 前缀）+ 侧边导航「项目」图形面板；Cursor 里是同一套 MCP 工具（多一个 `open_panel`）+ 浏览器面板，服务由脱离 Cursor 的守护进程托管。2026-12-15 起同时承载 GitHub 部署运维的操作面。同一台机器上 ZCode 与 Cursor 共用一份数据，看到的是同一批项目与服务。

数据默认在平台数据根（Windows 为 `%APPDATA%\rune-projects`，macOS 为 `~/Library/Application Support/rune-projects`，Linux 为 XDG data 目录）：`data/`（SQLite 库 + project_data）、`runtime/`（进程表、服务日志、拉起端点、守护进程登记）；可在数据根的 `config.json` 里用 `{"dataDir": "..."}` 重定位，或用环境变量 `RUNE_PROJECTS_DATA_DIR`。

## 铁律（先读这个）

1. **长驻进程先登记再启动**（全局铁律在本插件落地）：不要用裸命令（`npm run dev`、`uvicorn`、`python app.py`、`nohup` 等）后台拉起服务。先 `register_service`（或 `import_services` / `scan_directory`）登记，再 `start_service` 启动。
2. **启动前先看现状**：`list_services` / `service_statuses`。已在运行的服务（包括外部进程启动的）会被跳过，不会重复拉起。
3. **启动后必须验证**：`service_statuses` 确认 running（配了健康检查路径的看 healthy），`service_logs` 看启动日志。起不来就如实报告日志里的报错。
4. **id 或名称均可**：`project` / `service` / `group` 参数可填 id 或名称；名称重名时工具会要求改用 id。
5. **端口占用的处理**：`start_service` 的 `force` 缺省为 true，会结束占用端口的进程；`start_service_group` / `start_all_services` 缺省为 false，端口被占的服务会启动失败并报出占用者。占用者身份不明时，先跟用户确认再传 `force: true`。
6. **env 里常存密钥**：`list_services` 默认把 env 的值打码。确需读值（例如要合并修改 env）才传 `includeEnvValues: true`，读到的值不回显到对话、不写进任何文件。
7. **用完即停**：ZCode 桌面端在运行时服务经扩展宿主拉起，Cursor 里经守护进程拉起，两种都是**跨会话持久运行**（关掉 Cursor 也不停），任务结束不会自动停止；不需要继续跑的服务用 `stop_service` 收掉。
8. **`update_service` 的 env 是整体覆盖**：只改一个键也要先读出完整 env 再写回。
9. **部署写操作先预演、再确认**：`deploy_merge` / `deploy_dispatch` / `deploy_cancel_run` / `deploy_rerun` / `deploy_create_branch` / `deploy_environments` / `deploy_secrets` / `deploy_variables` 的写操作默认只预演，返回 `dryRun: true` 与将要执行的计划。先把计划讲给用户，得到确认后才传 `confirm: true`。合并到部署分支（合并链终点）就是上生产。
10. **secret 的值能不经过对话就不经过**：`deploy_secrets` 设值时 `value` 会出现在工具调用的参数里。优先请用户在面板「部署 → 环境」里填（值只经 stdin 交给 `gh`）；确需由 agent 设置时（比如从密码库取值），取到后直接作为参数传入，不在回复里复述、不写进文件。

## 标准流程

1. `status` —— 自检：数据目录、`supervisorReady`、`launcher`（`extension-host` / `daemon` = 服务可跨会话持久；`session` = 随本会话回收）。守护进程模式下还有 `panelUrl`：守护进程在跑时是浏览器面板地址，没在跑时为 `null`。
2. `list_projects` —— 定位项目，拿到 project id。
3. `list_services` / `list_service_groups` —— 看已登记的服务、依赖与分组。
4. 未登记时：`detect_project`（单目录）或 `scan_directory`（递归）探测 → `register_service` / `import_services` 登记。
5. `service_statuses` —— 看哪些已在运行、哪些端口被外部进程占着。
6. `start_service` / `start_service_group` / `start_all_services` —— 按依赖拓扑启动。
7. `service_statuses` + `service_logs` —— 验证。
8. 停止：`stop_service` / `stop_service_group` / `stop_all_services`（重启同理用 `restart_*`）。

## 部署运维流程

一个服务组对应一个 GitHub 仓库，全部经本机 GitHub CLI（`gh`）完成。`status` 的 `githubCli` 为 `null` 说明没装 `gh`：提示用户安装并 `gh auth login`，不要改用裸 `gh` 命令绕过工具。

1. `list_service_groups` —— 看服务组的 `repoUrl`。没绑定时用 `update_service_group` 设置（`owner/repo` 或 GitHub 链接）；按需一并配置 `environments`（环境→分支，「检查配置」解析分支的首选提示）、`deploy.analysisBranch`（解析分支，一般填开发分支）与 `deploy.mergeChain`（合并链，如 `["dev", "dev-deploy-to-test", "deploy"]`）；都没配时「检查配置」回落仓库默认分支。
2. `deploy_overview` —— 仓库信息、分支、workflow、最近运行、Environment 列表。
3. **分支**：`deploy_compare`（head 相对 base 领先/落后多少、提交列表）→ `deploy_merge`（先预演看计划：快进还是合并提交；确认后 `confirm: true`）。
4. **运行**：`deploy_runs` → `deploy_run`（作业与步骤）→ `deploy_run_logs`（可只取某个 job）。手动触发：`deploy_workflow_inputs` 读输入定义 → `deploy_dispatch`（必填项与未定义的键会被拦下）。
5. **环境**：`deploy_config_check` 找出缺失的 secrets / variables → `deploy_secrets` / `deploy_variables` 补齐 → 再查一次确认齐全。

## 工具速查

| 分组 | 工具 |
|---|---|
| 自检 | `status` |
| 项目 | `list_projects` `create_project` `update_project` `delete_project` `project_workspace_path` |
| 服务定义 | `list_services` `register_service` `update_service` `delete_service` `import_services` |
| 探测 | `detect_project` `scan_directory` |
| 启停 | `start_service` `stop_service` `restart_service` `start_all_services` `stop_all_services` |
| 状态日志 | `service_statuses` `service_logs` `clear_service_logs` |
| 服务组 | `list_service_groups` `create_service_group` `update_service_group` `delete_service_group` `start_service_group` `stop_service_group` `restart_service_group` |
| 部署运维 | `deploy_overview` `deploy_branches` `deploy_compare` `deploy_merge` `deploy_create_branch` `deploy_workflows` `deploy_workflow_inputs` `deploy_dispatch` `deploy_runs` `deploy_run` `deploy_run_logs` `deploy_cancel_run` `deploy_rerun` `deploy_environments` `deploy_secrets` `deploy_variables` `deploy_config_check` |
| 面板（仅 Cursor） | `open_panel`（在默认浏览器打开面板并返回地址；守护进程没在跑时自动拉起） |

要点：

- **服务类型**：`fastapi`（`venvPath` + `entryPoint`，会重组 uvicorn 命令——启动命令里自定义的 import string 会被丢弃，复杂入口一律用 custom）、`react`（缺省 `pnpm run dev`）、`custom`（任意 `startCommand`）、`desktop`（同 custom）。非 fastapi 可选 `shell: "cmd" | "powershell"`，缺省 cmd。
- **依赖**：`dependsOn` 填服务 id 或名称；启动时自动先按拓扑拉起被依赖的服务。
- **日志**：落盘在 `<数据根>\runtime\service-logs\<服务id>.log`，每行带时间戳、已去 ANSI。外部进程启动的服务日志可能不在本插件，`service_logs` 会如实提示——想看日志就用本插件启动它（先停再起）。
- `stop_service` / `service_logs` 只填 `service` 时会在全部项目里定位，跨项目重名才需要带 `project`。
- **部署运维**：`deploy_environments` / `deploy_secrets` / `deploy_variables` 用 `action` 区分 list / create|set / delete；`deploy_secrets` 的列表只回名称（GitHub 不回显值）；`workflow` 参数可填 id、名称或文件路径；「检查配置」解析哪个文件由服务组的 `deploy.workflowFile` 决定，缺省 `.github/workflows/build-docker.yml`。

## 边界

- **持久性取决于拉起方在不在**：ZCode 下纯 CLI 会话（桌面端未运行，`status` 的 `launcher` 为 `session`）里启动的服务挂在会话进程树上，会话结束即被回收；Cursor 下由守护进程托管，与 Cursor 是否还开着无关。守护进程 15 分钟没有请求会自行退出，但已拉起的服务由各自的监督进程托管，不受影响；下次需要时自动再拉起。
- **只做本地**：不含云端同步、云端缺陷、内网穿透。
- **部署运维只做操作面**：不含 webhook 感知与轮询告警（那需要常驻的公网服务），也不做镜像仓库 / 部署服务器 / 配置中心的凭据注入——这类私有设施的凭据由你用各自的技能取到后，经 `deploy_secrets` / `deploy_variables` 写入。
- **部署运维依赖本机 GitHub CLI**：`gh` 不在 PATH 上时可用环境变量 `RUNE_PROJECTS_GH_CMD` 指定命令。
- **Windows 一等支持**（进程树结束用 taskkill、GBK 日志兜底）；POSIX 可运行但未做一等测试。
- **MCP 由 PATH 上的 `node` 启动**，需要 Node 22.13 及以上；报「内置模块 node:sqlite 不可用」就是 Node 太旧。
