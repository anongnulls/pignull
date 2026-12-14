# pignull command-line agent

Use `pignull` in a working directory to ask a model about files, run tools and review changes. The same agent runs in the interactive terminal, [print and JSON modes](docs/cli.md), [RPC](docs/rpc.md) and the [TypeScript SDK](docs/sdk.md).

## Start from a checkout

Follow the [source installation instructions](docs/quickstart.md) to build the CLI and optionally create the `pignull` command link used below. Without a link, use `node packages/coding-agent/dist/bundle/cli.js` from the repository root. Start the agent from the folder you want to work in.

```sh
pignull --version
pignull
```

Run `/login` to configure a provider account or API key. For the [Claude Code route](docs/subscriptions.md#claude-pro-or-max), sign in to the isolated profile with `pignull auth login claude-code`. Use `/model` to choose a model, including a [local endpoint](docs/models.md#configure-a-compatible-endpoint). Google AI Ultra sign-in requires a dedicated OAuth client. See [Subscriptions](docs/subscriptions.md) and [environment variables](docs/environment-variables.md).

Start with a small task such as “Explain the test command in @package.json”. Tools can execute commands and write files with your permissions. Check [project trust and isolation](docs/security.md) before opening unfamiliar work.

## Work with the agent

- [Use the terminal](docs/usage.md) to add files, queue tasks and interrupt a run. `/hotkeys` lists active shortcuts.
- [Manage sessions](docs/sessions.md) with `/resume`, `/tree` and `/fork`. Use `/export` for a local copy.
- [Configure defaults](docs/configuration.md), [keybindings](docs/keybindings.md) and [themes](docs/themes.md). The default `system` theme follows the terminal appearance in monochrome.
- Reuse [prompt templates](docs/prompt-templates.md) or [skills](docs/skills.md), add [extensions](docs/extensions.md), or connect [MCP servers](docs/mcp.md).
- Browse the [documentation index](docs/index.md) and [examples](examples/). The built-in read tool accepts `agent-docs:README.md` and paths such as `agent-docs:docs/cli.md`.

For source builds and checks, see the [repository guide](../../README.md). [MIT license](../../LICENSE).
