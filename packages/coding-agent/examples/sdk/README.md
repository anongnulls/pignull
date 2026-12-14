# SDK examples

Use `createAgentSession()` to embed pignull. For workflows that replace an
active session, [the runtime example](13-session-runtime.ts) demonstrates how to
recreate services for the new working directory and rebind event handlers.

## Running

Run `just install` once from the repository root. Start with a tool selection
example that creates sessions without sending a prompt.

```bash
cd packages/coding-agent
node examples/sdk/05-tools.ts
```

By default, the SDK reads settings, credentials and resources from
`~/.pignull/agent`. Setting `PIGNULL_HOME` selects `$PIGNULL_HOME/agent`.
You can also set `PIGNULL_CODING_AGENT_DIR` directly when `PIGNULL_HOME` is unset.
Project resources live under `.pignull/`. Use a trusted project and profile.
Extensions can run code, and a session can use tools even with in-memory history.

Examples that send prompts need a [configured provider](../../docs/providers.md).
Prompts and project context can leave your machine. To run the minimal example
with normal model selection and persistent history, use `node examples/sdk/01-minimal.ts`.

## Examples

| File | Description |
|------|-------------|
| [`01-minimal.ts`](01-minimal.ts) | Simplest usage with all defaults |
| [`02-custom-model.ts`](02-custom-model.ts) | Select model and thinking level |
| [`03-custom-prompt.ts`](03-custom-prompt.ts) | Replace or modify system prompt |
| [`04-skills.ts`](04-skills.ts) | Discover, filter, or replace skills |
| [`05-tools.ts`](05-tools.ts) | Built-in tool allowlists |
| [`06-extensions.ts`](06-extensions.ts) | Add inline handlers or pass trusted extension paths |
| [`07-context-files.ts`](07-context-files.ts) | AGENTS.md context files |
| [`08-prompt-templates.ts`](08-prompt-templates.ts) | File-based prompt templates |
| [`09-api-keys-and-oauth.ts`](09-api-keys-and-oauth.ts) | Use the default credential store, custom paths or an in-memory key |
| [`10-settings.ts`](10-settings.ts) | Set compaction and retry options, persist a thinking level |
| [`11-sessions.ts`](11-sessions.ts) | In-memory, persistent, continue, list sessions |
| [`12-full-control.ts`](12-full-control.ts) | Replace everything, no discovery |
| [`13-session-runtime.ts`](13-session-runtime.ts) | Manage runtime-backed session replacement |
| [`14-codemode-mcp.ts`](14-codemode-mcp.ts) | Add the `codemode`, `tool_search`, and MCP extensions |

The custom paths in examples 09, 10 and 12 use an `sdk-example/` directory
inside the selected agent directory. Example 10 writes `settings.json` there.
Examples 09 and 12 accept an optional `MY_ANTHROPIC_KEY` for the runtime key
override. Example 14 starts enabled MCP servers. Remote HTTP connections
require `PIGNULL_ALLOW_MCP_NETWORK=1`.

## Stream a reply

Run this from `packages/coding-agent`. The loader adds a prompt instruction,
the session allows four file inspection tools, and the subscription reports
tool names without logging their results.

```bash
node --input-type=module <<'JS'
import { createAgentSession, DefaultResourceLoader, getAgentDir, SessionManager } from "./dist/index.js";

const resourceLoader = new DefaultResourceLoader({
  cwd: process.cwd(),
  agentDir: getAgentDir(),
  appendSystemPromptOverride: (base) => [...base, "Be concise."],
});
await resourceLoader.reload();

const { session } = await createAgentSession({
  resourceLoader,
  tools: ["read", "grep", "find", "ls"],
  sessionManager: SessionManager.inMemory(),
});

try {
  session.subscribe((event) => {
    if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
      process.stdout.write(event.assistantMessageEvent.delta);
    } else if (event.type === "tool_execution_start") {
      console.error("Running", event.toolName);
    } else if (event.type === "agent_settled") {
      process.stdout.write("\n");
    }
  });
  await session.prompt("What does this package do?");
} finally {
  session.dispose();
}
JS
```

## Session options

| Option | Default | Description |
|--------|---------|-------------|
| `modelRuntime` | Runtime using the agent directory's `auth.json` and `models.json` | Model registry and authentication |
| `cwd` | Session manager's directory or `process.cwd()` | Working directory |
| `agentDir` | `getAgentDir()` | Global configuration directory |
| `model` | Restored model, settings or first available model | Model to use |
| `thinkingLevel` | Restored level, settings or `medium` | Clamped to model capabilities |
| `tools` | Configured defaults or `read`, `bash`, `edit`, `write` plus enabled extension and custom tools | Select tools by name or pattern. Use only `+name` and `-name` entries to adjust defaults |
| `customTools` | `[]` | Additional tool definitions |
| `resourceLoader` | `DefaultResourceLoader` | Extensions, skills, prompts, themes and context files |
| `sessionManager` | A new persistent session | Session history and persistence |
| `settingsManager` | `SettingsManager.create(cwd, agentDir)` | Settings and overrides |

See [the SDK guide](../../docs/sdk.md) for additional options and events.
