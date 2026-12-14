# pignull architecture

`pignull` is a Node.js coding agent supporting an interactive terminal UI, one-shot print/JSON modes, an RPC subprocess protocol, and an embeddable session SDK. Static HTML export produces self-contained session snapshots.

## Execution flow

1. [packages/coding-agent/src/cli.ts](packages/coding-agent/src/cli.ts) loads the egress guard before any other module, then hands off to [main.ts](packages/coding-agent/src/main.ts) to parse arguments, handle subcommands, and select an execution mode.
2. [project-trust.ts](packages/coding-agent/src/core/project-trust.ts) gates project-level resources, while [agent-session-services.ts](packages/coding-agent/src/core/agent-session-services.ts) initializes settings, credentials, model definitions, and extensions.
3. [packages/agent/src/agent-loop.ts](packages/agent/src/agent-loop.ts) assembles model requests from session history and tool definitions, executes tool calls locally or over MCP, and feeds results back into subsequent turns.
4. [session-manager.ts](packages/coding-agent/src/core/session-manager.ts) stores conversation entries in a parent-linked tree so sessions can branch and resume cleanly.

| Mode | Entrypoint | Usage |
| --- | --- | --- |
| Interactive TUI | [packages/coding-agent/src/modes/interactive/](packages/coding-agent/src/modes/interactive/) | Run `pignull`; use `/model` and `/settings` interactively. |
| Print / JSON stream | [packages/coding-agent/src/modes/print-mode.ts](packages/coding-agent/src/modes/print-mode.ts) | Pass `-p` for plain text or `--mode json` for event streams. |
| RPC subprocess | [packages/coding-agent/src/modes/rpc/](packages/coding-agent/src/modes/rpc/) | Run `pignull --mode rpc` for newline-delimited JSON request/response control. |
| Embedded SDK | [packages/coding-agent/src/core/sdk.ts](packages/coding-agent/src/core/sdk.ts) | Call `createAgentSession()`, subscribe to events, and dispose when done. |

## Workspace layout

`npm run build:offline` (invoked by `just build`) compiles the eight workspaces in dependency order:

| Package | Role |
| --- | --- |
| [packages/telemetry](packages/telemetry/) | No-op telemetry compatibility interfaces and local helpers |
| [packages/schema](packages/schema/) | Eval-free JSON Schema validation |
| [packages/tui](packages/tui/) | Terminal input, differential rendering, canvas color management, and native clipboard addon |
| [packages/codemode](packages/codemode/) | QuickJS WebAssembly worker sandbox for tool-calling scripts |
| [packages/mcp](packages/mcp/) | Model Context Protocol stdio/HTTP clients and OAuth helpers |
| [packages/ai](packages/ai/) | Built-in model catalog, provider authentication, and streaming API adapters |
| [packages/agent](packages/agent/) | Agent turn loop, tool execution, and event streaming |
| [packages/coding-agent](packages/coding-agent/) | CLI entrypoint, session management, built-in tools, extensions, and terminal UI |

Build outputs include the bundled CLI (`packages/coding-agent/dist/bundle/cli.js`), worker chunks (`chunks/codemode-worker.js`, `chunks/image-resize-worker.js`), and the compiled native clipboard addon (`packages/tui/dist/native/`). Search helpers in [tools-manager.ts](packages/coding-agent/src/utils/tools-manager.ts) resolve `rg` and `fd` from `PATH`.

The terminal theme engine in [packages/coding-agent/src/modes/interactive/theme/](packages/coding-agent/src/modes/interactive/theme/) defaults to a monochrome palette (`system` / `mono-dark` / `mono-light`) that follows OS/terminal light and dark appearance while keeping alternate colored themes selectable via `/settings` or `--use-theme`.

## Profile storage and isolation

[config.ts](packages/coding-agent/src/config.ts) stores profile data under `~/.pignull/agent` by default. Setting `PIGNULL_HOME` redirects storage to `$PIGNULL_HOME/agent` and takes precedence over `--agent-dir` and `PIGNULL_CODING_AGENT_DIR`.

- `auth.json`, `models.json`, and `settings.json` can hold API credentials, custom endpoints, and extension settings; keep them private.
- Sessions are saved under `sessions/` unless `--no-session` is passed or `--session-dir` overrides the location.
- Flags such as `--no-context-files`, `--no-skills`, `--no-extensions`, `--no-mcp`, and `--no-tools` narrow the input and capability surface for untrusted repositories.

## Network guard

[packages/coding-agent/src/security/egress-firewall.ts](packages/coding-agent/src/security/egress-firewall.ts) is imported first by the CLI, RPC, and SDK entrypoints. It wraps Node.js networking modules (`fetch`, `WebSocket`, `http`, `https`, `http2`, `net`, `tls`, `dgram`, `dns`, and `worker_threads.Worker`), blocks banned telemetry/metadata destinations unconditionally, and enforces `PIGNULL_STRICT_EGRESS=1` + `PIGNULL_ALLOWED_EGRESS_HOSTS` with `ERR_PIGNULL_EGRESS_BLOCKED`. See [PRIVACY_AUDIT.md](PRIVACY_AUDIT.md) for the full scope and boundaries.
