# Environment Variables

Set [process configuration](#process-configuration) and [network controls](#network-controls) before launching the CLI. [Providers](providers.md#use-an-api-key-from-the-environment) lists API-key variables. Child processes can inherit the environment, including credentials. Limit access to the variables each task needs.

## Process Marker

The CLI and RPC entry points set two process markers:

- `AI_AGENT=pignull` is a generic marker that lets tooling identify pignull as the agent that launched the process.
- `PIGNULL_CODING_AGENT=true` lets child processes detect when pignull started them.

Child processes inherit both markers. They are not session-specific and are not set automatically when pignull is embedded through the SDK.

## Shell Tool Session Environment

Commands run by the `bash` and `powershell` tools receive the current pignull session state:

| Variable | Description |
|----------|-------------|
| `PIGNULL_SESSION_ID` | Current session ID |
| `PIGNULL_SESSION_FILE` | Absolute path to the current session JSONL file; unset for ephemeral sessions |
| `PIGNULL_PROVIDER` | Currently selected model provider |
| `PIGNULL_MODEL` | Currently selected model ID |
| `PIGNULL_REASONING_LEVEL` | Current effective reasoning level: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max` |

The values are resolved when each command starts. Switching models or changing the reasoning level therefore affects the next shell command without restarting pignull. For a [virtual model](virtual-models.md), `PIGNULL_PROVIDER` and `PIGNULL_MODEL` identify the selection. The assistant message records the physical model that answered.

When asked which model or provider is running, inspect these variables instead of inferring the answer from the system prompt:

```bash
printf '%s/%s\n' "$PIGNULL_PROVIDER" "$PIGNULL_MODEL"
printf 'reasoning=%s session=%s\n' "$PIGNULL_REASONING_LEVEL" "$PIGNULL_SESSION_ID"
```

A persistent session file can contain prompts, responses, tool output and other sensitive data. Keep it private.

These variables are injected into the LLM-callable `bash` and `powershell` tools. They are not injected into user-entered `!` or `!!` commands.

### Custom Shell Tools

Tools created with `createBashTool()` or `createPowerShellTool()` expose the session environment by default when registered with pignull. Injection happens before `spawnHook`, so a hook receives the variables in `ctx.env`:

```typescript
const bashTool = createBashTool(cwd, {
  spawnHook: (ctx) => ({
    ...ctx,
    env: { ...ctx.env, CI: "1" },
  }),
});
```

Disable session metadata independently of the spawn hook:

```typescript
const powershellTool = createPowerShellTool(cwd, {
  exposeSessionEnvironment: false,
  spawnHook: (ctx) => ctx,
});
```

When disabled, pignull removes inherited values for these variables so nested pignull processes do not expose stale parent-session metadata.

## Process configuration

| Variable | Description |
|----------|-------------|
| `PIGNULL_HOME` | Profile root, normally `~/.pignull`. When set, the [agent directory](configuration.md#agent-directory) is `$PIGNULL_HOME/agent` even with `--agent-dir` |
| `PIGNULL_CODING_AGENT_DIR` | Select an agent directory when `PIGNULL_HOME` is unset. `--agent-dir` overrides this variable |
| `PIGNULL_CODING_AGENT_SESSION_DIR` | Override session storage. `--session-dir` takes precedence |
| `PIGNULL_PACKAGE_DIR` | Override the package asset directory, for example in a Nix store |
| `PIGNULL_BIN_DIR` | Used by [`just install`](quickstart.md#1-build-from-source) to request a command link. No link is created by default |
| `PIGNULL_SELF_UPDATE_COMMAND` | Whitespace-separated command and arguments used only with `pignull update --self --run-configured`. Overrides the global `selfUpdateCommand` setting. See [Custom update command](cli.md#custom-update-command) |
| `PIGNULL_ALLOW_EXTERNAL_SKILLS` | Set to `1` to include the [additional user skills directory](skills.md#load-a-skill) |
| `PIGNULL_CODEMODE_MAX_WORKERS` | Maximum codemode workers alive at once across all sessions in the process; default `2`. Each worker's script may use up to 256 MB. Raise it when one process runs several sessions, such as in-process subagents. Further scripts wait for a free worker. See [Codemode](codemode.md) |
| `PIGNULL_CACHE_RETENTION` | Set to `long` for extended provider prompt caching where supported |
| `PIGNULL_CLEAR_ON_SHRINK` | Set to `1` to clear empty rows when rendered content shrinks; the `terminal.clearOnShrink` setting takes precedence. See [Settings](settings.md) |
| `PIGNULL_HARDWARE_CURSOR` | Set to `1` to show the hardware cursor; see [Terminal setup](terminal-setup.md) |
| `PIGNULL_CLIPBOARD_OSC52` | Set to `1` to also send copied text to the terminal with OSC 52 after the local clipboard write, as pignull does over SSH. Use it when a remote client reaches pignull without SSH variables, such as a multiplexer attached from another machine or a remote IDE daemon |
| `PIGNULL_HYPERLINKS` | Override OSC 8 hyperlink detection with `1`, `0`, or `auto` |
| `PIGNULL_PROGRAM_STATUS` | Override OSC 7501 program status detection: `1` always reports, `0` never reports; otherwise pignull reports only after the terminal confirms support. See [Terminal setup](terminal-setup.md#program-status) |
| `OSC7577_TOKEN` | Set by terminals that support OSC 7577 program resume, not by you. pignull reports how to resume the session and removes the variable from the environment of every process it starts. See [Terminal setup](terminal-setup.md#program-resume) |
| `PIGNULL_IMAGE_PROTOCOL` | Override inline image detection with `kitty`, `iterm2`, `none`, or `auto` |
| `PIGNULL_TRUE_COLOR` | Override truecolor detection with `1`, `0`, or `auto`. The monochrome themes always request 24-bit colors |
| `PIGNULL_TUI_ESC_TIMEOUT` | How long to wait after a lone ESC before treating it as Escape, in milliseconds; defaults to `100` over SSH and `10` otherwise. Increase if Alt-key input is misread as Escape |
| `VISUAL`, `EDITOR` | External editor fallback when `externalEditor` is unset |
| `PIGNULL_NO_TERMINAL_CHROME` | Set to `1` to disable the macOS Terminal.app window color integration |

## Network controls

| Variable | Description |
|----------|-------------|
| `PIGNULL_OFFLINE` | Set to `1` or pass `--offline` to limit startup requests and disable package downloads, remote catalog refreshes and custom update commands. A prompt or tool can still use the network |
| `PIGNULL_ALLOW_PACKAGE_NETWORK` | Set to `1` for [remote package operations](packages.md#install-and-manage-packages) |
| `PIGNULL_ALLOW_MODEL_NETWORK` | Set to `1` to permit explicitly requested network catalog refreshes. Ordinary model requests do not need this switch |
| `PIGNULL_ALLOW_MCP_NETWORK` | Set to `1` for configured remote HTTP [MCP servers](mcp.md) during tasks. Explicit connection checks, sign-in and stdio programs can contact services separately |
| `PIGNULL_ALLOW_AMBIENT_AUTH` | Use `1`, `true`, `yes` or `on` to allow ambient host provider API-key/OAuth variables, AWS/Google Cloud default credential chains (`~/.aws`, `~/.config/gcloud`), and host Hugging Face token files (`~/.cache/huggingface/token`). Disabled by default |
| `PIGNULL_CLAUDE_CODE` | Set to `1` for the [Claude Code provider](subscriptions.md#claude-pro-or-max). Requires a signed-in `claude` client on `PATH`. Strict egress mode blocks this external client |
| `PIGNULL_GOOGLE_AI_ULTRA_CLIENT_ID`, `PIGNULL_GOOGLE_AI_ULTRA_CLIENT_SECRET` | Approved Google Desktop app OAuth credentials for [Google AI Ultra sign-in and renewal](subscriptions.md#google-ai-ultra-plan) |
| `PIGNULL_GITHUB_COPILOT_CLIENT_ID` | User-configured GitHub OAuth app client ID required for GitHub Copilot device-code login (fails closed when unset) |
| `PIGNULL_RADIUS_OAUTH_CLIENT_ID` | User-configured gateway OAuth client ID required for Radius login and token refresh (fails closed when unset) |
| `PIGNULL_GITLAB_DUO_OAUTH_CLIENT_ID` | User-configured GitLab OAuth application ID required by the `custom-provider-gitlab-duo` example extension (fallback: `GITLAB_DUO_OAUTH_CLIENT_ID`) |
| `PIGNULL_CODEX_OAUTH_CLIENT_ID`, `PIGNULL_XAI_OAUTH_CLIENT_ID`, `PIGNULL_KIMI_OAUTH_CLIENT_ID`, `PIGNULL_META_OAUTH_CLIENT_ID` | Optional overrides for the default public subscription OAuth client IDs used by OpenAI Codex, xAI, Kimi Code, and Meta |
| `PIGNULL_SEND_SESSION_HEADERS` | Set to `1` to permit optional session affinity headers on compatible provider requests. Prompt cache keys and request correlation IDs are separate |
| `PIGNULL_STRICT_EGRESS` | Use `1`, `true`, `yes` or `on` to restrict covered Node.js requests to loopback and allowed hosts |
| `PIGNULL_ALLOWED_EGRESS_HOSTS` | Comma-separated hostnames for strict mode. Prefix a name with `.` or `*.` to include the domain and its subdomains |
| `PIGNULL_REQUIRE_OS_SANDBOX` | Set to `1` by `just test-egress` to require the OS controls used for that test |
| `HTTP_PROXY`, `HTTPS_PROXY` | Proxy URLs for HTTP clients that honor these variables |

A blocked request can surface as `ERR_PIGNULL_EGRESS_BLOCKED`. Native code, subprocesses and services behind local proxies can make their own connections. See the [network and privacy guide](../../../PRIVACY_AUDIT.md).

Provider credentials such as `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, and provider-specific configuration are listed in [Providers](providers.md#use-an-api-key-from-the-environment).
