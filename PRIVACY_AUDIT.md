# Privacy and network behavior in pignull

This document explains what network traffic `pignull` can generate, how its built-in egress controls work, and what the automated checks cover.

## Outbound network touchpoints

Dependency installation (`just install`) contacts npm registries to fetch locked packages, compilers, and WebAssembly runtimes. Build-time fetches are separate from runtime operation.

The following features can initiate runtime requests. External tools and provider clients have independent network behavior.

| Action | Responsible code | Data transmitted and notes |
| --- | --- | --- |
| Account sign-in or token refresh | [packages/ai/src/auth/](packages/ai/src/auth/) | OAuth codes, refresh tokens, and provider account metadata. Browser-based sign-in uses your browser's own session state. |
| Model requests (TUI, `-p`, JSON, RPC, SDK) | [packages/agent/src/agent-loop.ts](packages/agent/src/agent-loop.ts) and [packages/ai/src/api/](packages/ai/src/api/) | Prompts, conversation history, attached files, tool schemas, and tool outputs sent to the selected provider or custom base URL. |
| Tools, extensions, and MCP servers | [packages/coding-agent/src/extensions/mcp/](packages/coding-agent/src/extensions/mcp/) | Local commands, configured HTTP MCP servers, and any network targets accessed by user-enabled tools or extensions. |
| Package installs or model catalog refresh | [packages/coding-agent/src/core/package-manager.ts](packages/coding-agent/src/core/package-manager.ts) | Registry, Git, or provider catalog requests when explicitly enabled via opt-in flags. |
| Session exports and RPC output | [packages/coding-agent/src/core/export-html/](packages/coding-agent/src/core/export-html/) | Writes local files or streams; downstream transmission depends on how you handle the output. |

Additional notes on external providers:
- **Claude Code provider** spawns the locally installed `claude` CLI in an isolated profile under `$PIGNULL_HOME/providers/claude` (`HOME`, `XDG_*`, and `CLAUDE_CONFIG_DIR`) with a bare allowlisted environment (preserving `USER`/`LOGNAME` only on macOS, where `pignull` also provisions and unlocks an isolated `0600` file keychain `Library/Keychains/isolated.keychain-db` inside that synthetic `HOME` so the host macOS Login Keychain is never touched). Sign in with `pignull auth login claude-code` (and sign out with `pignull auth logout claude-code`). The empty `.login-completed` marker in this profile controls local discovery. An explicit `PIGNULL_ALLOW_AMBIENT_AUTH=1` lets the native client use `CLAUDE_CODE_OAUTH_TOKEN` for tasks. The agent keeps direct API keys out of this route. Native client traffic and real subscription billing remain unverified. Strict egress mode blocks this provider and its external auth subcommands because the in-process guard cannot govern a separate executable.
- **ChatGPT and Codex** identify the client to OpenAI. The ChatGPT login flow passes `agent_name_hint` and a stable installation identifier (`ext_agent_host_id`, formatted as `urn:uuid:<deviceId>`) to the authorization endpoint. The ID is saved in profile settings and reused across logins. Codex requests include an `originator` label, `chatgpt-account-id`, and session or request identifiers in `session-id` and `x-client-request-id`. These identifiers can link requests. See [the login flow](packages/ai/src/auth/oauth/openai-chatgpt.ts) and [Codex transport](packages/ai/src/api/openai-codex-responses.ts).
- **Google AI Ultra** ([packages/ai/src/providers/google-ai-ultra.ts](packages/ai/src/providers/google-ai-ultra.ts)) requires your own approved Google Desktop OAuth client credentials supplied via environment variables; see [packages/coding-agent/docs/subscriptions.md#google-ai-ultra-plan](packages/coding-agent/docs/subscriptions.md#google-ai-ultra-plan).
- Provider subscriptions may carry their own authentication, metering, or native client reporting requirements; review your provider's terms before sending sensitive material.

## Runtime egress controls

[packages/coding-agent/src/security/egress-firewall.ts](packages/coding-agent/src/security/egress-firewall.ts) installs at module load time in the CLI, RPC, and SDK entrypoints and wraps Node.js networking primitives (`fetch`, `WebSocket`, `http`, `https`, `http2`, `net`, `tls`, `dgram`, `dns`, and `worker_threads.Worker`):

- **Default mode:** blocks known telemetry, analytics, auto-updater, CDN, and cloud metadata/link-local addresses (IPv4, IPv6, and mapped forms).
- **Strict mode (`PIGNULL_STRICT_EGRESS=1`):** restricts covered Node.js requests to loopback (`127.0.0.0/8`, `::1`, `localhost`) plus hosts listed in `PIGNULL_ALLOWED_EGRESS_HOSTS` (comma-separated hostnames; leading `.` or `*.` matches the named host and subdomains). Built-in denylist entries remain blocked.
- **Offline and opt-in switches:** `--offline` or `PIGNULL_OFFLINE=1` suppresses startup network calls. Remote MCP HTTP servers, package downloads, and remote model catalog fetches require explicit opt-ins (`PIGNULL_ALLOW_MCP_NETWORK=1`, `PIGNULL_ALLOW_PACKAGE_NETWORK=1`, `PIGNULL_ALLOW_MODEL_NETWORK=1`).
- **Profile, subprocess, and ambient-auth isolation:** state lives under `$PIGNULL_HOME` (default `~/.pignull`). Ambient host provider API-key/OAuth environment variables, host AWS/Google Cloud credential chains (`~/.aws`, `~/.config/gcloud`), and host Hugging Face token files (`~/.cache/huggingface/token`) are ignored by default; store credentials via `/login` in `$PIGNULL_HOME/agent/auth.json` or opt in with `PIGNULL_ALLOW_AMBIENT_AUTH=1`. External `~/.agents/skills` remain opt-in (`PIGNULL_ALLOW_EXTERNAL_SKILLS=1`). Spawned `claude-code` sessions and local stdio MCP servers receive bare allowlisted environments rooted at `$PIGNULL_HOME/providers/claude/{home,xdg}` and `$PIGNULL_HOME/mcp/<server-id>/{home,xdg}` (plus explicit `config.env` for MCP servers), while the user's `bash` tool retains normal host `HOME` with ambient provider and cloud secrets stripped by default (unless `PIGNULL_ALLOW_AMBIENT_AUTH=1` is set). Package discovery stays inside `$PIGNULL_HOME/agent/npm` and project `.pignull/npm` without host global `npm root -g` fallback.

When a request is blocked, the guard throws `ERR_PIGNULL_EGRESS_BLOCKED`. Because in-process guards only cover Node.js APIs (not native binaries, child shells, or external proxies), use an OS sandbox, dedicated user account, or VM if you require process-tree isolation.

## Fork removals and stubs

Compared with upstream `earendil-works/pi` (`6e1bc6f77f8096a431f6e41fe9d193eb67a73ade`), `pignull` removes the desktop/web applications, hosted gateway, hosted session viewer, telemetry exporters, and automatic `rg`/`fd` binary downloads. Compatibility stubs remain for [version-check.ts](packages/coding-agent/src/utils/version-check.ts) and [packages/telemetry/](packages/telemetry/).

Removed paths, banned domains, and banned packages are tracked in [strip-manifest.json](strip-manifest.json); fork-maintained files are listed in [fork-stubs-manifest.json](fork-stubs-manifest.json); baseline provenance is recorded in [gnull-contract.json](gnull-contract.json). Under `scrubbed-baseline` history mode, raw upstream commit objects are intentionally excluded from `.git/objects`. Inspect fork changes from the scrubbed baseline tag with:

```sh
git diff --stat pignull-baseline..HEAD
```

## Automated verification and scope

Run the static and runtime checks from the repository root with a disposable `PIGNULL_HOME`:

```sh
PIGNULL_HOME="$(mktemp -d)" just audit-privacy
PIGNULL_HOME="$(mktemp -d)" just test-egress
```

- `just audit-privacy` validates manifests, lockfiles, banned domains/dependencies, monochrome theme tokens, and built outputs.
- CI also runs `npm audit` on every tracked npm lockfile before installing dependencies. This online check sends dependency names and versions to the npm registry and fails on advisories of any severity.
- In a clean source checkout, `node scripts/audit-privacy.mjs --allow-missing-dist` runs the source checks alone. Once any distribution directory exists, the full build and its notices are required.
- `just test-egress` runs [scripts/test-egress.mjs](scripts/test-egress.mjs) with `PIGNULL_REQUIRE_OS_SANDBOX=1` (`sandbox-exec` on macOS; `unshare -Urmn` with private resolver mounts and an `LD_PRELOAD` libc tracer on Linux). It checks TCP and DNS negative controls, local resolution, tracer startup and observed loopback connections on Linux, in-process bypass resistance, isolated home behavior, sentinel-leak isolation checks for ambient auth, `claude-code`, and stdio MCP servers, header sanitization against local OpenAI/Azure/Anthropic mock servers, disabled idle cache warming, and fail-closed offline subcommands.

These automated suites exercise local fixtures and short idle windows; they do not cover live third-party subscription logins, external provider CLIs, or unrestricted tool execution. If you observe unexpected network activity, follow the private reporting steps in [SECURITY.md](SECURITY.md).
