# Quickstart

You need a source checkout, a working directory and access to a model. You can connect a subscription or API key, or use a [local server](llama-cpp.md).

## 1. Build from source

On macOS or Linux, start with Git, Bash, a [patched Node.js release](../../../docs/INSTALL.md#all-platforms), npm, just and a C compiler. See the [repository guide](../../../README.md) for build prerequisites and checks. For other platforms see [Windows](windows.md) and [Termux](termux.md).

```bash
git clone https://github.com/tenignull/pignull
cd pignull
PIGNULL_BIN_DIR="$HOME/.pignull/bin" just install
export PATH="$HOME/.pignull/bin:$PATH"
pignull --version
pignull --help
```

`just install` fetches locked dependencies and builds the workspace. The example also requests a `pignull` link and adds its directory to `PATH` for this shell. Keep the checkout in place. To use the link in another shell, include the same directory in that shell’s `PATH`.

To skip the link, leave `PIGNULL_BIN_DIR` unset and run `just install`. From the checkout, substitute `node packages/coding-agent/dist/bundle/cli.js` for `pignull` in the examples. Use the absolute path to that file from other directories.

Install `fd` and `rg` (ripgrep) on your `PATH` for file search. The agent does not download search binaries.

## 2. Start the agent

Change to a working folder you control and run the command.

```bash
cd /path/to/project
pignull
```

The working folder determines file resolution and session grouping. Project settings and executable resources require [project trust](security.md#understand-project-trust). Context files have their own [discovery rules](configuration.md#context-files).

## 3. Choose a model

Check [Subscriptions](subscriptions.md) for plan-specific setup. Most hosted providers use `/login` for account sign-in or an API key. The [Claude subscription route](subscriptions.md#claude-pro-or-max) uses a separate signed-in client and an explicit opt-in at launch. Use `/model` to choose among available models. For local models, configure a [compatible endpoint](models.md#configure-a-compatible-endpoint) and select it with `/model`. See [providers](providers.md) for environment-based authentication.

## 4. Give the agent a task

Try a question about a file. Type `@` in the editor to search for it.

```text
Read @README.md and explain how to run this project's tests.
```

Press `Enter` to submit. Check each tool result and review any changes. Tools can run without individual confirmation. Use a container or another sandbox for untrusted work. See [Security](security.md).

## Continue later

Sessions are saved by default. From the same working folder, resume the latest one with `pignull --continue` or pick another with `pignull --resume`. See [sessions and context](sessions.md) for branching, compaction and local export.

## Choose how to customize

| Need | Start with |
|---|---|
| Give persistent instructions for a folder | [Context files](configuration.md#context-files) |
| Reuse text from the `/` menu | [Prompt template](prompt-templates.md) |
| Add task-specific instructions and supporting files | [Skill](skills.md) |
| Add executable tools, commands or event handlers | [Extension](extensions.md) |
| Build a custom terminal component | [Terminal UI](tui.md) |
| Change the terminal palette | [Theme](themes.md) |
| Connect another model service | [Custom provider](custom-provider.md) |
| Install several resources together | [Package](packages.md) |

## Update or uninstall

Review changes in your source checkout and rerun `just install` there to rebuild the command. See [CLI](cli.md#update-pignull-or-packages) for package updates and custom build commands.

If you requested a command link, remove that symbolic link to uninstall the command. This leaves your checkout and [agent directory](configuration.md#agent-directory) intact. Keep credentials, settings and saved sessions private.
