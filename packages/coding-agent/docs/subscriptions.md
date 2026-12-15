# Subscriptions

Look up your plan in the [table](#supported-subscriptions) and select the corresponding provider ID. Most subscriptions use `/login` in the agent. [Claude Pro or Max](#claude-pro-or-max) uses the separately installed Claude Code client. A separate [provider key](providers.md) can incur usage charges outside a plan.

## Sign in with your account

1. Run `/login`, choose **Sign in with an account** and pick the subscription. You can also open a provider directly, for example `/login openai-codex`.
2. Follow the browser or device instructions. On a headless machine, open the sign-in link on a machine with a browser. If the callback cannot reach the CLI, use the manual option when offered. Enter a redirect URL or code only in the sign-in prompt.
3. After sign-in, choose a model tagged with that provider ID, such as `[openai-codex]`.

The [agent directory](configuration.md#agent-directory) holds `auth.json`, which contains private credentials. The client can renew credentials while the provider allows it. Run `/login` again when prompted. Use `/logout` to remove the local credential. To revoke access at the provider, use its account settings.

## Use the plan's API key

Create a key for the specific plan in your provider account. Run `/login`, choose **Sign in with an API key**, pick the provider and paste the key into the credential prompt. This saves the key in `auth.json`. To supply it through an ambient environment variable instead, set `PIGNULL_ALLOW_AMBIENT_AUTH=1` along with the variable listed below.

## Supported subscriptions

| Subscription | Provider ID | Connect with |
|---|---|---|
| [Claude Pro or Max](#claude-pro-or-max) | `claude-code` | Signed-in Claude Code client on `PATH` |
| [ChatGPT plan](#chatgpt-plan) | `openai`, `openai-codex` | Sign in |
| [GitHub Copilot](#github-copilot) | `github-copilot` | Sign in (requires `PIGNULL_GITHUB_COPILOT_CLIENT_ID`) |
| [Google AI Ultra plan](#google-ai-ultra-plan) | `google-ai-ultra` | Sign in |
| [Kimi Code](#kimi-code) | `kimi-coding` | Sign in or API key |
| [Meta Muse](#meta-muse) | `meta` | Sign in |
| [SuperGrok or X Premium](#supergrok-or-x-premium) | `xai` | Sign in |
| [OpenCode Go](#opencode-go) | `opencode-go` | API key |
| [Z.AI GLM Coding Plan](#zai-glm-coding-plan) | `zai`, `zai-coding-cn` | API key |
| [Qwen Token Plan](#qwen-token-plan) | `qwen-token-plan`, `qwen-token-plan-individual` and their `-cn` variants | API key |
| [Xiaomi MiMo Token Plan](#xiaomi-mimo-token-plan) | `xiaomi-token-plan-ams`, `xiaomi-token-plan-sgp`, `xiaomi-token-plan-cn` | API key |

Model availability, permissions and usage limits depend on the account and organization. A listed provider identifies a client integration. Confirm access with the provider before relying on a plan.

### Claude Pro or Max

Install Claude Code separately and make sure `claude` is on your `PATH`. `pignull` runs Claude Code in an isolated profile under `$PIGNULL_HOME/providers/claude` (`HOME`, `XDG_*`, and `CLAUDE_CONFIG_DIR`) rather than host `~/.claude`. On macOS, `pignull` automatically provisions and unlocks an isolated `0600` file keychain (`Library/Keychains/isolated.keychain-db` inside that synthetic `HOME`) so the host macOS Login Keychain is never touched. Sign in to that isolated profile first:

```bash
pignull auth login claude-code
```

From a working directory you trust, select an alias:

```bash
pignull --provider claude-code --model sonnet
```

Choose `sonnet`, `opus` or `haiku`. You can inspect the aliases with `pignull --list-models claude-code`. A successful login stores an empty `.login-completed` marker in the isolated profile. Listing models checks this marker without launching the client. If you already signed in with an older release, run the login command again or use `PIGNULL_CLAUDE_CODE=1` to list the aliases. Use `PIGNULL_CLAUDE_CODE=0` to disable the route. An explicit `PIGNULL_ALLOW_AMBIENT_AUTH=1` also allows tasks to use `CLAUDE_CODE_OAUTH_TOKEN` without a profile login. Sign-in and sign-out still target the isolated profile. Only the native client can confirm account access at task time. To resume a saved session, use the same environment from the same directory.

```bash
pignull --resume
```

The agent forwards user text and images received since the last assistant response. When the preceding reply completed successfully through Claude Code and includes a native session ID, the next request resumes a fork of that native session. Custom system prompts and history from other providers do not transfer. Restate any context needed after a provider switch.

The client runs with `--safe-mode` and `--strict-mcp-config`. The agent maps selected `read`, `write`, `edit`, `bash`, `grep` and `find` tools to the client’s native tools. Extension tools, external plugins and configured MCP servers are unavailable through this route. The client handles sign-in, context, network requests, metering and tool permissions. Review its settings before sending project data. The local aliases use estimated limits and placeholder prices, so check usage with the provider.

`PIGNULL_STRICT_EGRESS=1` blocks this external client. `--offline` limits startup activity and does not isolate a task. Real subscription usage and billing behavior remain unverified.

Use `pignull auth logout claude-code` to sign out of the isolated profile. The `anthropic` provider is a separate [direct API route](providers.md#use-an-api-key-from-the-environment). Do not paste Claude Code credentials into the agent.

### ChatGPT plan

- Run `/login openai` and choose **Sign in with ChatGPT** to use the `openai` chat models available to that account. The [decision model](models.md#use-decision-models) requires a separate OpenAI API key.
- Run `/login openai-codex` to use the Codex route through ChatGPT. Choose an `openai-codex` model in `/model`.

### GitHub Copilot

This integration does not embed upstream or third-party editor OAuth client credentials. Set `PIGNULL_GITHUB_COPILOT_CLIENT_ID` to your own GitHub OAuth app client ID before running `/login github-copilot` (and keep it set in your environment when renewing credentials). Enter your GitHub Enterprise domain or leave it blank for github.com, then follow the device sign-in instructions. If asked about enabling additional models, review the list first and enter `yes` to request the listed policy changes or leave the answer blank to keep current permissions.

### Google AI Ultra plan

This integration requires a Google AI Ultra account and an OAuth client approved for your application. The executable contains no client credentials for this plan. A plan alone cannot enable the integration.

1. Register your own Google Desktop app OAuth client for the loopback callback at `127.0.0.1` and path `/oauth2callback`. Confirm the application has access to the `https://www.googleapis.com/auth/generative-language.peruserquota` scope.
2. Supply `PIGNULL_GOOGLE_AI_ULTRA_CLIENT_ID` and `PIGNULL_GOOGLE_AI_ULTRA_CLIENT_SECRET` through a protected environment before starting pignull. Make them available for token renewal too. Keep them out of source, session prompts and shared settings.
3. Run `/login google-ai-ultra`. Review the data-use notice and sign in with the account on the plan. If the browser cannot reach the callback, use the manual prompt in the CLI.
4. After the connection succeeds, select a `google-ai-ultra` model in `/model`. If authorization fails, check the client, account and scope before retrying.

Review Google's [Gemini API terms](https://ai.google.dev/gemini-api/terms#unpaid-services) before sending sensitive content. The login notice warns that prompts and responses may be logged and reviewed. If the plan reaches its limit, check the provider's message for a reset time. A Gemini API key under `google` or `GEMINI_API_KEY` is a separate billing route.

### Kimi Code

Run `/login kimi-coding` and choose **Sign in with Kimi Code** to use the device code. For a membership key, choose **Sign in with an API key** or set `KIMI_API_KEY`.

### Meta Muse

Run `/login meta` and choose **Sign in with Meta**. Follow the device instructions. When the sign-in expires, repeat the process.

### SuperGrok or X Premium

Run `/login xai` and choose **Sign in with SuperGrok or X Premium**. Enter the device code on the provider's site.

### OpenCode Go

Use `/login opencode-go` or set `OPENCODE_API_KEY`. The same variable also serves OpenCode Zen (`opencode`). Check the provider ID in the model picker to avoid using a different billing route.

### Z.AI GLM Coding Plan

Use the GLM Coding Plan key with `zai` and `ZAI_API_KEY` for the global service, or `zai-coding-cn` and `ZAI_CODING_CN_API_KEY` for the China service.

### Qwen Token Plan

Create a key on the Token Plan page for your edition and region. Select the corresponding provider in the table.

| Plan | Provider ID | Environment variable |
|---|---|---|
| Team | `qwen-token-plan` | `QWEN_TOKEN_PLAN_TEAM_API_KEY` |
| Team (China) | `qwen-token-plan-cn` | `QWEN_TOKEN_PLAN_TEAM_CN_API_KEY` |
| Personal | `qwen-token-plan-individual` | `QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY` |
| Personal (China) | `qwen-token-plan-individual-cn` | `QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY` |

### Xiaomi MiMo Token Plan

Use the key from the Token Plan page. Match the region in your plan's base URL to the provider ID.

| Region | Provider ID | Environment variable |
|---|---|---|
| Europe (`token-plan-ams`) | `xiaomi-token-plan-ams` | `XIAOMI_TOKEN_PLAN_AMS_API_KEY` |
| Singapore (`token-plan-sgp`) | `xiaomi-token-plan-sgp` | `XIAOMI_TOKEN_PLAN_SGP_API_KEY` |
| China (`token-plan-cn`) | `xiaomi-token-plan-cn` | `XIAOMI_TOKEN_PLAN_CN_API_KEY` |
