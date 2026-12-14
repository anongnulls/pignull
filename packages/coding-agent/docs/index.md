# pignull

The terminal agent can inspect a project, edit files and run commands for a task. It sends the active conversation, selected context and tool results to the model you choose. Tools and extensions run with your process permissions. Review [security and project trust](security.md) before using unfamiliar projects or unattended automation.

## Start a session

1. [Build from source](quickstart.md) and start `pignull` in a working directory.
2. [Choose a model](models.md) using a subscription, API key, local server or compatible endpoint.
3. [Work in the terminal](usage.md) to reference files, run commands and guide the agent.
4. [Continue or branch a session](sessions.md) to resume later or explore another approach.

[How the agent works](how-it-works.md) describes the agent loop, context and session storage.

## Customize your setup

Use [configuration](configuration.md) for user and project settings. The [customization guide](quickstart.md#choose-how-to-customize) compares instructions, prompt templates, skills, extensions and packages. [Themes](themes.md) control terminal appearance.

## Automate or embed

Use [print mode](cli.md#invocation-and-output) for scripted tasks, [JSON events](json.md) for a structured stream, [RPC](rpc.md) to control a separate process or the [TypeScript SDK](sdk.md) to run sessions inside an application.

## Reference and setup

Look up [CLI options](cli.md), [slash commands](slash-commands.md), [settings](settings.md), [providers](providers.md), [keybindings](keybindings.md) and [environment variables](environment-variables.md).

For platform-specific help, see [terminal setup](terminal-setup.md), [Windows](windows.md), [tmux](tmux.md), [Termux on Android](termux.md) or [containerization](containerization.md).
