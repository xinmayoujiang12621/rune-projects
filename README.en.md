# rune-projects

Local project & microservice hosting — one plugin for both [ZCode](https://github.com/zai-org/ZCode) and [Cursor](https://cursor.com) (Grok Build). No extra desktop client required: manage local projects, register and start/stop microservices and service groups with dependency-topology ordering, and read service logs — from conversations (MCP tools) and from a GUI panel. Once a service group is bound to a GitHub repository it also handles deploy operations: merging branches, triggering and watching Actions, and managing environment configuration. In ZCode the panel is the "Projects" side view; in Cursor it is a browser panel and services are hosted by a daemon that outlives Cursor.

| | |
|---|---|
| Form | 45 MCP tools (+ `open_panel` under Cursor) + GUI panel (ZCode: side view; Cursor: browser page) |
| Runtime dependencies | No npm packages (`node:sqlite` + hand-written MCP stdio); deploy operations need the GitHub CLI installed locally |
| Platform | Windows first-class; POSIX works but is not first-class tested |
| Tests | 123 (incl. cross-process integration tests and headless-browser click flows), enforced in CI |
| License | MIT |

## Why

Running local services (fastapi / react / custom dev servers) usually means a pile of background processes started with bare commands: did it start, who holds the port, where are the logs, did anyone stop it. rune-projects puts all of that under discipline:

- **Register before you start**: services are registered (`register_service` / directory scanning via `scan_directory`) and then started (`start_service`) — no bare-command background launches; start/stop/restart all go through the plugin.
- **Dependency topology**: declare `dependsOn`; starting a service pulls its dependencies first.
- **Process hosting**: each service gets a detached supervisor process that captures stdout/stderr, strips ANSI, timestamps and appends to a log file; services persist across sessions (launched through the ZCode extension host, or through the daemon under Cursor) and survive the end of a chat or closing the editor.
- **Status & logs**: running/pid/health/port-holder at a glance; per-service logs readable from both the panel and conversations.
- **GUI panel**: overview, service management (group start/stop), log center (search / auto-scroll / clear), deploy operations, dark & light themes.
- **Deploy operations (the hands-on half)**: with a service group bound to a GitHub repository, merge branches, advance along a merge chain step by step, trigger and watch Actions, and check an environment's secrets / variables against what the deploy workflow references — all through the local GitHub CLI. Writes only preview by default and run after confirmation.

## Data location

Data lives in the plugin's own platform data directory and can be relocated as a whole:

```
<data root>/
  config.json          optional: {"dataDir": "..."} relocates the root (lower priority than the env var)
  data/
    rune-projects.db   SQLite (WAL): projects (legacy todos/phase_records tables kept)
    project_data/<id>/ microservices.json, service_groups.json (service groups, incl. deploy binding: repository, environment→branch, merge chain)
  runtime/
    services-runtime.json   runtime process table
    service-logs/<id>.log   service logs (+ exit state)
    launch-endpoint.json    launch endpoint (owned by the extension host or the daemon)
    daemon.json             daemon record (pid/port/token; absent while the daemon is not running)
    daemon.log              daemon start/stop and errors
```

ZCode and Cursor on the same machine share this data: both see the same projects and services, and only one launcher exists at a time (the owner recorded in the endpoint file).

Resolution order for the data root: env var `RUNE_PROJECTS_DATA_DIR` > `dataDir` in `config.json` > platform default (Windows `%APPDATA%\rune-projects`, macOS `~/Library/Application Support/rune-projects`, Linux `${XDG_DATA_HOME:-~/.local/share}/rune-projects`).

## Install

Prerequisite: Node ≥ 22.13 on PATH (the MCP server is launched with `node`).

### ZCode

1. In ZCode open **Plugin Marketplace → Add → Add Plugin Marketplace** and paste this repository (`https://github.com/xinmayoujiang12621/rune-projects`; a GitHub repository, Git URL, or local directory all work as a source).
2. Under **Personal → \<market\> → Rune 项目** click **Install**; manage it under **Settings → Plugins**.
3. Start a new task and try, e.g.: "Show the status of all services in project demo, start xxx-backend, confirm it is up and paste the latest logs." Expect the agent to call `service_statuses` → `start_service` → `service_statuses` / `service_logs` and report running state plus the log tail; a "Projects" entry appears in the side navigation.

### Cursor (Grok Build)

1. In Cursor open **Customize → Plugins → Add marketplace** and paste this repository (`https://github.com/xinmayoujiang12621/rune-projects`; the marketplace manifest is `.cursor-plugin/marketplace.json` at the repo root).
2. Under **Personal → \<market\> → Rune 项目** click **Install**.
3. Start a new chat and try, e.g.: "Open the project panel, then show the status of all services in project demo." Expect the agent to call `open_panel` (the panel opens in the default browser at `http://127.0.0.1:<port>/`) and then `service_statuses`. The daemon is started automatically the first time a service is launched; services keep running after Cursor is closed. To try it locally without a marketplace, copy `plugins/rune-projects` into `~/.cursor/plugins/local/` and reload the window.

Deploy operations additionally need the [GitHub CLI](https://cli.github.com) installed and logged in via `gh auth login` (scope `repo`; `workflow` as well to read and write workflow files). Without it everything else keeps working — calling a deploy tool returns install instructions.

## MCP tools

| Group | Tools |
|---|---|
| Self-check | `status` (`panelUrl` included in daemon mode) |
| Projects | `list_projects` `create_project` `update_project` `delete_project` `project_workspace_path` |
| Service defs | `list_services` (env values redacted) `register_service` `update_service` `delete_service` `import_services` |
| Detection | `detect_project` `scan_directory` |
| Start/stop | `start_service` (force defaults to true — takes over occupied ports) `stop_service` `restart_service` `start_all_services` `stop_all_services` |
| Status & logs | `service_statuses` `service_logs` `clear_service_logs` |
| Service groups | `list_service_groups` `create_service_group` `update_service_group` `delete_service_group` `start_service_group` `stop_service_group` `restart_service_group` |
| Deploy ops | `deploy_overview` `deploy_branches` `deploy_compare` `deploy_merge` `deploy_create_branch` `deploy_workflows` `deploy_workflow_inputs` `deploy_dispatch` `deploy_runs` `deploy_run` `deploy_run_logs` `deploy_cancel_run` `deploy_rerun` `deploy_environments` `deploy_secrets` `deploy_variables` `deploy_config_check` |
| Panel (Cursor only) | `open_panel` |

`project` / `service` / `group` accept an id or a (unique) name. The agent workflow guide lives in [`skills/rune-projects/SKILL.md`](plugins/rune-projects/skills/rune-projects/SKILL.md) (Chinese).

## Deploy operations

One service group maps to one GitHub repository. Set the group's repository (`repoUrl`: `owner/repo` or a GitHub URL), optionally its environment→branch mapping (`environments`) and merge chain (`deploy.mergeChain`, e.g. `dev → dev-deploy-to-test → deploy`), and both the panel's "部署" tab and the `deploy_*` tools have something to work on.

- **Branches**: compare two branches (ahead/behind plus the commit list); merging fast-forwards when possible and creates a merge commit otherwise. Each step of the merge chain can be advanced on its own.
- **Runs**: list Actions runs, inspect jobs, steps and logs, dispatch (the workflow's input definition is read automatically), cancel, rerun.
- **Environments**: list, create and delete GitHub Environments and manage their secrets and variables; "check config" parses the deploy workflow and reports which referenced secrets / variables are missing.
- **Safe by default**: writes — merge, create branch, dispatch, cancel, rerun, environment changes — only **preview** and return the plan they would execute; pass `confirm=true` to actually run. Merging into the deploy branch is a production deploy. Secret values travel to `gh` over stdin for encryption and never appear on the command line, in tool output, or on disk.
- **What it deliberately leaves out**: the watch-and-alert half (receiving webhooks, polling, alerting) needs an always-on public endpoint and does not belong in a local plugin; injecting credentials from private infrastructure (image registries, deploy servers, config centers) is left to the agent.

## Development

```bash
npm install
npm run typecheck      # two tsconfigs (Node side / panel side)
npm run build          # esbuild: dist/{mcp,supervisor,daemon,extension-main}.cjs + dist/panel.html (inlined CSS/JS)
npm test               # node:test; data dirs are redirected to temp dirs, deploy ops run against a fake gh
npm run preview:panel  # optional (build first): isolated data + fake gh + headless-Chrome screenshots to %TEMP%\rp-preview
npm run preview:panel -- --daemon   # same, but screenshots the daemon-hosted browser panel (real HTTP bridge)
```

`dist/` is committed — installing copies the plugin directory verbatim; nothing is built on the user's machine.

### Architecture notes

- **Process model**: the MCP process is session-scoped (ZCode on Windows puts it in a KILL_ON_JOB_CLOSE Job Object, so anything it spawns dies with the session), so long-running services are never held by it directly. Each service gets a detached supervisor process (double-spawned via a `--detach` intermediary). There are two possible launchers and only one exists at a time: the ZCode desktop extension host (opens a 127.0.0.1 loopback endpoint on activation) or the daemon `daemon.cjs` (for hosts without an extension host such as Cursor; started on demand when the MCP runs with `--daemon`). The MCP delegates launches to a live endpoint and falls back to an in-session launch otherwise. The endpoint file records the current owner, and a latecomer never preempts a live owner.
- **Daemon**: single instance per data root, exits after 15 idle minutes; serves launch requests and the browser panel on the same loopback port (the API requires a bearer token and a loopback Host header). Cursor hands stdio MCP children a whitelisted environment, so the daemon fills in the user's environment before detaching (reading the registry on Windows) — services then get the same environment as under the ZCode desktop.
- Inside the extension host `process.execPath` is the Electron binary — the supervisor must be launched with `ELECTRON_RUN_AS_NODE=1`; the supervisor strips that variable from the service environment.
- **Concurrency**: read-modify-write of the JSON stores holds a cross-process file lock (`<file>.lock/owner-*.json`, atomic exclusive creation); the runtime process table on disk is the source of truth, with OS-level pid-alive probing.
- **Deploy operations**: there is no bundled GitHub client — each call spawns a short-lived `gh` process that handles auth, pagination and secret encryption; the plugin holds no credentials and stores nothing from GitHub. The panel never talks to GitHub itself; everything goes through panel tools on the Node side.
- Full invariants: [`AGENTS.md`](AGENTS.md) (Chinese).

## License

[MIT](LICENSE)
