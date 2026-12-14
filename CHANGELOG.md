# Changelog

本插件遵循语义化版本；数据层变更（路径/文件名）在 0.x 阶段视为破坏性变更，升级前请看本文件。

## 0.2.0 - 2026-12-14

### Changed（破坏性：数据位置）

- 数据默认位置改为插件自己的平台数据目录：Windows `%APPDATA%\rune-projects`、macOS `~/Library/Application Support/rune-projects`、Linux `${XDG_DATA_HOME:-~/.local/share}/rune-projects`。目录结构：`data/`（SQLite 库 + `project_data/`）、`runtime/`（进程表 + 服务日志 + 拉起端点）、`workspace/`。
- 库文件名 `axin.db` → `rune-projects.db`；运行时进程表 `x9-microservices-runtime.json` → `services-runtime.json`；服务日志目录 `x9-service-logs` → `service-logs`；拉起端点文件 → `launch-endpoint.json`。
- 环境变量 `RUNE_PROJECTS_APP_DATA_DIR` / `RUNE_PROJECTS_CONFIG_DIR` 合并为 `RUNE_PROJECTS_DATA_DIR`；新增数据根下 `config.json` 的 `{"dataDir": "..."}` 重定位（优先级：环境变量 > config.json > 平台默认）。
- 0.1.x 的旧数据不会自动迁移：旧位置在 `%APPDATA%\Rune\axin.db` 与 `%APPDATA%\Rune\project_data\`、`~/.rune/.zcode/v2/`，需要手动搬移（0.1.x 曾直接与 Rune 桌面客户端共用数据）。

### Changed（定位）

- 插件定位从「Rune 客户端项目板块的抽离」改为独立项目：不再依赖、也不再读写 Rune 桌面客户端；skill 与工具描述同步去前置化。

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
