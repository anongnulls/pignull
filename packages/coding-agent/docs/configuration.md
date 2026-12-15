# Configuration

The CLI reads user and project settings. User-level configuration lives in the agent directory, which defaults to `~/.pignull/agent`. Project configuration lives in `.pignull` under the working directory and loads after [project trust](security.md#understand-project-trust) is granted. To locate sessions before runtime trust resolution, the CLI consults a project’s `sessionDir` only with saved trust or `--approve`. Use `--no-approve` to skip project settings even when trust is saved.

In interactive mode, use `/settings` to change common preferences. For other options, ask pignull to update the configuration or edit the relevant files directly. Run `/reload` after manually changing settings, keybindings, instructions, or resources.

## Agent directory

The paths below use `<agent-dir>` for the active agent directory. When `PIGNULL_HOME` is set, the CLI uses `$PIGNULL_HOME/agent`. Otherwise `--agent-dir` overrides `PIGNULL_CODING_AGENT_DIR`. SDK applications can pass [`agentDir`](sdk.md).

| Path | Responsibility |
|---|---|
| `<agent-dir>/settings.json` | User-level [settings](settings.md), including preferences, defaults, resource paths, and resource package declarations. |
| `<agent-dir>/keybindings.json` | Custom terminal UI and application [keybindings](keybindings.md). |
| `<agent-dir>/mcp.json` | [MCP servers](mcp.md) available in every project. |
| `<agent-dir>/models.json` | [Compatible endpoints, models, and model overrides](models.md#configure-a-compatible-endpoint). |
| `<agent-dir>/auth.json` | Saved API keys and OAuth credentials. |
| `<agent-dir>/sessions/` | Default [session storage](sessions.md#control-session-storage). |
| `<agent-dir>/output/` | Saved tool output, MCP resources and codemode images. |
| `<agent-dir>/AGENTS.override.md`, `AGENTS.md`, `AGENTS.MD`, `CLAUDE.md`, or `CLAUDE.MD` | User instructions applied across working directories. |
| `<agent-dir>/SYSTEM.md` | Replaces the default system prompt. |
| `<agent-dir>/APPEND_SYSTEM.md` | Adds instructions to the system prompt. |
| `<agent-dir>/extensions/` | User [extensions](extensions.md). |
| `<agent-dir>/skills/` | User [skills](skills.md) and supporting files. |
| `<agent-dir>/prompts/` | User [prompt templates](prompt-templates.md) exposed as slash commands. |
| `<agent-dir>/themes/` | User [theme](themes.md) files. |

## Project `.pignull` directory

| Path | Responsibility |
|---|---|
| `.pignull/settings.json` | Project-level [settings](settings.md), resource paths, and resource package declarations. |
| `.pignull/mcp.json` | Project [MCP servers](mcp.md). |
| `.pignull/SYSTEM.md` | Replaces the system prompt for the project. |
| `.pignull/APPEND_SYSTEM.md` | Adds project-specific instructions to the system prompt. |
| `.pignull/extensions/` | Project extensions. |
| `.pignull/skills/` | Project skills and supporting files. |
| `.pignull/prompts/` | Project prompt templates exposed as slash commands. |
| `.pignull/themes/` | Project theme files. |

For `SYSTEM.md` and `APPEND_SYSTEM.md`, the trusted project file takes precedence over the corresponding agent-directory file. Files with the same name are not combined.

## Context files

The agent loads its own instructions from the agent directory and collects context files between the Git repository root and the working directory. Outside Git it checks only the working directory for project instructions.

An `AGENTS.override.md` replaces `AGENTS.md` or `CLAUDE.md` only in the same directory. It does not suppress context files from the agent directory or other directories.

Context-file discovery does not require project trust. Review these files before sending a task because their contents may enter the model request.
