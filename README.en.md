# rune-projects

Local project & microservice hosting — a [ZCode](https://github.com/zai-org/ZCode) plugin. No extra desktop client required: manage local projects, phases and todos, register and start/stop microservices and service groups with dependency-topology ordering, and read service logs — both from ZCode conversations (MCP tools) and from the side panel (GUI).

| | |
|---|---|
| Form | 35 MCP tools + a "Projects" side-panel view |
| Runtime dependencies | None (`node:sqlite` + hand-written MCP stdio, zero npm packages) |
| Platform | Windows first-class; POSIX works but is not first-class tested |
| Tests | 77 (incl. cross-process integration tests), enforced in CI |
| License | MIT |

> Origin: independently ported from the "Projects" board of the Rune desktop client (not open source). Since 0.2.0 it is fully standalone and no longer reads or writes any data of that client.

## Why

Running local services (fastapi / react / custom dev servers) usually means a pile of background processes started with bare commands: did it start, who holds the port, where are the logs, did anyone stop it. rune-projects puts all of that under discipline:

- **Register before you start**: services are registered (`register_service` / directory scanning via `scan_directory`) and then started (`start_service`) — no bare-command background launches; start/stop/restart all go through the plugin.
- **Dependency topology**: declare `dependsOn`; starting a service pulls its dependencies first.
- **Process hosting**: each service gets a detached supervisor process that captures stdout/stderr, strips ANSI, timestamps and appends to a log file; with the ZCode desktop running, services persist across sessions.
- **Status & logs**: running/pid/health/port-holder at a glance; per-service logs readable from both the panel and conversations.
- **GUI panel**: the "Projects" side navigation — overview, service management (group start/stop), log center (search / auto-scroll / clear), todos, dark & light themes.

## Data location

Data lives in the plugin's own platform data directory and can be relocated as a whole:

```
<data root>/
  config.json          optional: {"dataDir": "..."} relocates the root (lower priority than the env var)
  data/
    rune-projects.db   SQLite (WAL): projects, phases, todos
    project_data/<id>/ microservices.json, service_groups.json
  runtime/
    services-runtime.json   runtime process table
    service-logs/<id>.log   service logs (+ exit state)
    launch-endpoint.json    extension-host launch bridge endpoint
  workspace/           default workspace for projects without a directory
```

Resolution order for the data root: env var `RUNE_PROJECTS_DATA_DIR` > `dataDir` in `config.json` > platform default (Windows `%APPDATA%\rune-projects`, macOS `~/Library/Application Support/rune-projects`, Linux `${XDG_DATA_HOME:-~/.local/share}/rune-projects`).

### Migrating from 0.1.x

0.1.x stored data inside the Rune desktop client's directories (`%APPDATA%\Rune\axin.db`, `%APPDATA%\Rune\project_data\`, `~/.rune/.zcode/v2/`). 0.2.0 no longer touches those locations and does not migrate automatically; move the files manually as documented in the Chinese [README](README.md#从-01x-迁移).

## Install

1. In ZCode open **Plugin Marketplace → Add → Add Plugin Marketplace** and paste this repository's root directory (as a local marketplace), or wherever you distribute it.
2. Under **Personal → \<market\> → Rune 项目** click **Install**; manage it under **Settings → Plugins**.
3. Start a new task and try, e.g.: "Show the status of all services in project demo, start xxx-backend, confirm it is up and paste the latest logs." Expect the agent to call `service_statuses` → `start_service` → `service_statuses` / `service_logs` and report running state plus the log tail; a "Projects" entry appears in the side navigation.

Prerequisite: Node ≥ 22.13 on PATH (the MCP server is launched with `node`).

## MCP tools

| Group | Tools |
|---|---|
| Self-check | `status` |
| Projects | `list_projects` `create_project` `update_project` `delete_project` `project_workspace_path` |
| Phases | `list_phase_records` `transition_phase` `update_phase_record` |
| Todos | `list_todos` `create_todo` `update_todo` `delete_todo` |
| Service defs | `list_services` (env values redacted) `register_service` `update_service` `delete_service` `import_services` |
| Detection | `detect_project` `scan_directory` |
| Start/stop | `start_service` (force defaults to true — takes over occupied ports) `stop_service` `restart_service` `start_all_services` `stop_all_services` |
| Status & logs | `service_statuses` `service_logs` `clear_service_logs` |
| Service groups | `list_service_groups` `create_service_group` `update_service_group` `delete_service_group` `start_service_group` `stop_service_group` `restart_service_group` |

`project` / `service` / `group` accept an id or a (unique) name. The agent workflow guide lives in [`skills/rune-projects/SKILL.md`](plugins/rune-projects/skills/rune-projects/SKILL.md) (Chinese).

## Development

```bash
npm install
npm run typecheck      # two tsconfigs (Node side / panel side)
npm run build          # esbuild: dist/{mcp,supervisor,extension-main}.cjs + dist/panel.html (inlined CSS/JS)
npm test               # node:test; data dirs are redirected to temp dirs
npm run preview:panel  # optional: isolated data + headless-Chrome screenshots to %TEMP%\rp-preview
```

`dist/` is committed — installing copies the plugin directory verbatim; nothing is built on the user's machine.

### Architecture notes

- **Process model**: the MCP process is session-scoped (on Windows it sits in a KILL_ON_JOB_CLOSE Job Object, so anything it spawns dies with the session); each service gets a detached supervisor process (double-spawned via a `--detach` intermediary). Persistent launches go through the extension host: it opens a 127.0.0.1 loopback endpoint with a bearer token, and the MCP process delegates launches there when the endpoint is alive, falling back to an in-session launch otherwise.
- Inside the extension host `process.execPath` is the Electron binary — the supervisor must be launched with `ELECTRON_RUN_AS_NODE=1`; the supervisor strips that variable from the service environment.
- **Concurrency**: read-modify-write of the JSON stores holds a cross-process file lock (`<file>.lock/owner-*.json`, atomic exclusive creation); the runtime process table on disk is the source of truth, with OS-level pid-alive probing.
- Full invariants: [`AGENTS.md`](AGENTS.md) (Chinese).

## License

[MIT](LICENSE)
