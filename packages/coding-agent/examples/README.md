# Examples

Use pignull from a Node.js process, embed the SDK, or write your own extension.

## CLI integration

Run `just install` once from the repository root to build the workspace and link the CLI.
Then try the interactive client from the same directory.

```bash
cd packages/coding-agent
node examples/rpc-extension-ui.ts
```

Try `/select`, `/confirm`, `/input`, or `/editor` for local dialogs that work without a model.
Press Ctrl+D to quit. Ordinary messages go to the agent.

With a [provider configured](../docs/providers.md), you can also stream a single reply
from a child process. [`rpc-client.ts`](rpc-client.ts) uses the typed `RpcClient` to wait
for the run to settle. Both clients use `--no-session`. The agent can still use tools and
send project context to the selected provider. Run them in a trusted working directory.

```bash
node examples/rpc-client.ts "Explain this repository"
```

## Directories

### [sdk/](sdk/)
Programmatic usage via `createAgentSession()`. Shows how to customize models, prompts, tools, extensions, and session management.

### [extensions/](extensions/)
Explore examples by topic.

- Lifecycle event handlers (tool interception, safety gates, context modifications)
- Custom tools (todo lists, questions, subagents, output truncation)
- Commands and keyboard shortcuts
- Custom UI (footers, headers, editors, overlays)
- Git integration (checkpoints, auto-commit)
- System prompt modifications and custom compaction
- External integrations (SSH, file watchers, system theme sync)
- Custom providers (Anthropic with custom streaming, GitLab Duo)

## Documentation

- [SDK Examples](sdk/README.md)
- [CLI Integration](../docs/cli-integration.md)
- [Extensions Documentation](../docs/extensions.md)
- [Skills Documentation](../docs/skills.md)
