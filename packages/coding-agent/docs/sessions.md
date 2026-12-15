# Sessions and Context

The agent saves a conversation as a session. The active branch of that session supplies conversation history for the next model request. Use session commands to continue work, explore another branch, or reduce the amount of history sent to the model.

## Continue or switch sessions

The agent saves sessions automatically unless you start it with `--no-session`.

```bash
pignull --continue
pignull --resume
```

`--continue` opens the most recent session for the current directory. `--resume` opens the session picker. In interactive mode, `/resume` opens the same picker and `/new` starts a new session.

For a [Claude Code session](subscriptions.md#claude-pro-or-max), use the same isolated profile and working directory. The native client keeps its own history. Switching from another provider does not import the earlier conversation into Claude Code.

Each session records the working directory it was created in and never changes it. The agent runs a session in its working directory, so tools, `@path` references, project configuration, and context files resolve from there.

| Entry point | Working directory |
|---|---|
| `--continue` | The current directory |
| `--resume`, `/resume`, `--session`, `/import` | The session's working directory, which can differ from the current directory |
| `--fork`, or a `--session` ID from another directory that you choose to fork | The current directory, in a new session |

If a session's working directory no longer exists, for example after the project folder was renamed, interactive mode asks how to open it:

- **Continue** runs the session in the current directory. The agent does not store that choice, so it asks again the next time you open the session.
- **Fork** copies the session into the current directory as a new session with a new ID, like `--fork`. The original stays unchanged. The copy is stored like other new sessions for the current directory.
- **Cancel** leaves the current session open, or exits at startup.

Other modes exit with an error.

Use `/name` or `--name` to assign a recognizable session name. Run `/session` to verify the current session file, ID, message count, token usage, and cost.

The session picker lets you search, rename, and delete sessions. It can also show paths, change sorting, and limit results to named sessions. See [Keybindings](keybindings.md#sessions) for its shortcuts.

## Choose how to branch

The agent stores entries as a tree, so returning to an earlier point does not erase the branch you leave.

| Action | Result | Use it when |
|---|---|---|
| `/tree` | Moves within the current session file | Related alternatives should stay together |
| `/fork` | Creates a new session from an earlier user message | The alternative should become separate work |
| `/clone` | Copies the active branch into a new session | You want a separate copy of the current state |

In `/tree`, select a user message to put its text back in the editor. Edit and submit it to create another branch. Selecting an assistant response or another entry continues after that entry with an empty editor.

When you leave a branch, pignull can summarize it and attach that summary to the branch you enter. This preserves relevant work from the abandoned path without including every message from it.

For the persisted tree and entry types, see [Session Format](session-format.md).

## Manage conversation context

The model receives the active branch, not every branch in the session file. The agent combines that history with the system prompt, discovered context files, available tools, and loaded skill descriptions. [How the agent works](how-it-works.md#context) describes how those inputs are assembled.

The footer shows current context usage. When the active context approaches the model's limit, pignull normally compacts older history automatically. Compaction adds a summary and keeps recent messages. It does not delete the original session entries.

Run `/compact` to compact manually. You can add instructions when the summary should preserve a particular topic or decision. Configure automatic compaction and retained history through [Settings](settings.md#compaction).

Compaction can fail if the provider is unavailable or cannot accept the summarization request. Correct the provider problem and run `/compact` again. Disabling automatic compaction does not disable the manual command.

See [Compaction Reference](compaction.md) for thresholds, retained boundaries, branch-summary behavior, and extension hooks.

## Control session storage

By default, pignull stores sessions under `~/.pignull/agent/sessions/`, grouped by working directory. Use `--session-dir`, `PIGNULL_CODING_AGENT_SESSION_DIR`, or the `sessionDir` setting to choose another location. The CLI option has highest precedence.

Without one of these, a session opened by path or with another working directory still saves new sessions (`/new`, `/fork`, `/clone`) in the default folder of its working directory, not in the folder the opened file is in.

Use `--no-session` for an ephemeral run. An ephemeral session cannot be resumed after pignull exits.

## Export a session

Use `/export` to save a local HTML file or `/export notes.jsonl` to save a machine-readable transcript. Use `/import notes.jsonl` to open a JSONL session. Review exported files before sharing. They can contain prompts, model responses, tool arguments, command output, file contents and extension messages.

## Collect diagnostics

Run `/bug [description]` to prepare a local zip archive with diagnostic information. Choose whether to include a transcript. Asking the current model for a summary makes a model request. Inspect the archive for sensitive information before transferring it.
