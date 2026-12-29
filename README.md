# Rune Projects

[English](README.en.md)

在本机登记项目、按依赖启停微服务、查看日志和健康状态。Agent 通过 stdio MCP 操作，人工管理使用浏览器面板或命令行。三种入口共用一份数据。服务组还可以绑定 GitHub 仓库，使用本机 `gh` 查看 Actions、合并分支和管理部署环境。

## 安装

需要 Node.js ≥ 22.13。Windows 为主要测试平台。仓库随附 `dist/`，运行时不需要第三方 npm 包。在仓库根目录安装本地打包产物：

```sh
npm pack
npm install -g ./rune-projects-0.5.0.tgz
rune open
```

也可以直接运行 `node dist/cli.cjs open`。浏览器会打开本机面板，可新建项目、设置工作目录、扫描目录并登记服务。面板关闭后，已启动的服务仍由各自的监督进程托管。完成工作后请明确停止服务。

## 接入 Agent

每个 Agent 只配置一次。在支持本地 stdio 的宿主中填写命令 `rune`、参数 `mcp`。无需手动常驻 MCP。使用 JSON 的宿主可参考：

```json
{
  "mcpServers": {
    "rune-projects": {
      "command": "rune",
      "args": ["mcp"]
    }
  }
}
```

如果宿主找不到全局命令、不能运行 Windows 的 npm 命令脚本，或希望直接使用本仓库，请指定 `node` 和 `dist/mcp.cjs` 的绝对路径。例如在仓库根目录通过 PowerShell 注册到 Codex：

```powershell
codex mcp add rune-projects -- node (Resolve-Path ./dist/mcp.cjs).Path
```

新开一个会话，试试“列出 Rune 项目”“打开项目面板”“按依赖启动示例项目并检查日志”。46 个工具涵盖项目、服务、分组、扫描导入、日志、部署和面板。两个启动方式功能一致，不需要额外开关。标准输出仅传输 JSON-RPC。

### 从旧插件迁移

先停用原来的 IDE 插件和重复的 MCP 配置，再注册独立入口。原有本机项目和服务定义可继续使用，保留自定义数据目录设置。迁移不需要删除数据库或结束正在运行的服务。旧的守护进程可能继续提供旧面板，关闭旧标签页并等待空闲退出后重新打开即可。原 IDE 专属侧边视图已移除。

## 日常使用

| 命令 | 作用 |
| --- | --- |
| `rune open` | 打开 Web 面板并返回本机地址 |
| `rune projects` | 列出项目 |
| `rune status [项目]` | 查看总体状态或项目内的各个服务 |
| `rune start <项目> [服务]` | 启动项目或指定服务，不强占端口 |
| `rune stop <项目> [服务]` | 停止整个项目或指定服务 |
| `rune logs <服务> [项目]` | 读取最近 100 行日志 |
| `rune mcp` | 由 Agent 启动 stdio 服务 |

名称或 ID 均可，重名请用 ID。项目启动部分失败时命令返回非零退出码。MCP 单服务启动沿用历史行为，调用 `start_service` 时请传 `force=false`，避免结束占用端口的进程。部署写操作先预演，确认计划后再传 `confirm=true`。仅使用部署功能时需要安装并登录 GitHub CLI。

## 进程与数据

- 首次启动服务或打开面板时按需拉起守护进程。面板只监听 127.0.0.1 的随机端口，接口校验 Host 和访问令牌。不要对外转发此端口。
- 守护进程默认空闲 15 分钟退出，打开的面板每 45 秒保活。各个监督进程独立持有服务并采集日志。启动委托失败时会报错。
- Windows 上若 Agent 使用关闭即回收整个进程树的 Job，请先在独立终端运行 `rune open` 并保持面板开启，再由 Agent 启动服务。普通的进程脱离无法保证越过此类 Job 的生命周期。
- 数据根优先使用 `RUNE_PROJECTS_DATA_DIR`，其次读取默认根下 `config.json` 的 `dataDir`。默认根在 Windows 为 `%APPDATA%\rune-projects`，macOS 为 `~/Library/Application Support/rune-projects`，Linux 为 `${XDG_DATA_HOME:-~/.local/share}/rune-projects`。
- `data/` 保存 SQLite 数据库、服务与分组定义，`runtime/` 保存进程登记、端点与日志。配置可能包含敏感信息，请勿提交或分享。只给可信的本机 Agent 接入权限。

开发与验收见 [CONTRIBUTING.md](CONTRIBUTING.md)，版本变化见 [CHANGELOG.md](CHANGELOG.md)。
