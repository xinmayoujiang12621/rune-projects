# Rune Projects

Manage local projects, service groups, dependency-ordered startup, health checks, logs and GitHub deployments through a standalone stdio MCP server, a local Web panel and the `rune` CLI.

Use Node.js 22.13 or later. Windows is the primary test platform. From this checkout, run `npm pack`, then `npm install -g ./rune-projects-0.5.0.tgz`. No third-party runtime packages are required.

- Run `rune open` to register projects and services. Use `rune --help` for the CLI.
- Configure a trusted local agent to run `rune` with argument `mcp`, or `node` with the absolute path to `dist/mcp.cjs`. Use only one registration. Disable previous IDE plugin entries. The same local data is reused.
- The daemon starts on demand and exits after 15 idle minutes. A separate supervisor owns each service. Stop services explicitly with `rune stop <project> [service]`. For Windows hosts that kill an entire Job on exit, first run `rune open` from an independent terminal and keep the panel open.
- The panel listens on loopback only. Never expose its port or share runtime files. Set `RUNE_PROJECTS_DATA_DIR` to override the data directory consistently across clients.
- GitHub operations require the local GitHub CLI. MCP deployment writes are previews until confirmed. Use `force=false` with `start_service` to avoid terminating a port owner.

See the [Chinese guide](README.md) and [development instructions](CONTRIBUTING.md).
