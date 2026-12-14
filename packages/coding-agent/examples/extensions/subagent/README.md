# Subagents

The `subagent` tool delegates work to a separate CLI process with its own conversation. Each child inherits the parent environment and runs in the task's working directory. It can use the configured provider and tools, including tools that modify shared files. Review each definition before running it.

## Install from a checkout

Run these commands in Bash from the repository root. They link the extension, four sample agents and three optional prompt templates into your profile. Existing files are left in place. Keep the checkout available while using the links.

```bash
source_dir="$PWD/packages/coding-agent/examples/extensions/subagent"
agent_dir="${PIGNULL_CODING_AGENT_DIR:-$HOME/.pignull/agent}"
if [ -n "${PIGNULL_HOME:-}" ]; then
  agent_dir="$PIGNULL_HOME/agent"
fi
mkdir -p "$agent_dir/extensions/subagent" "$agent_dir/agents" "$agent_dir/prompts"
for file in index.ts agents.ts; do
  ln -s "$source_dir/$file" "$agent_dir/extensions/subagent/$file"
done
for dir in agents prompts; do
  for file in "$source_dir/$dir"/*.md; do
    ln -s "$file" "$agent_dir/$dir/${file##*/}"
  done
done
```

If you use `--agent-dir` without `PIGNULL_HOME`, set `agent_dir` to that directory before creating the links. Start `pignull` or run `/reload`. Edit the sample models if your provider doesn't offer them. To customize a linked file independently, replace the link with a copy first.

## Try a task

```text
Use scout to locate the session store and summarize its public API.
Run two scouts in parallel. Have one map model selection and the other map provider registration.
Chain scout and planner to locate the read tool and plan improvements.
```

Choose one mode per call.

| Mode | Arguments | Behavior |
| --- | --- | --- |
| Single | `{ agent, task }` | Runs one task. |
| Parallel | `{ tasks: [{ agent, task }, …] }` | Accepts up to eight tasks and runs four at a time. |
| Chain | `{ chain: [{ agent, task }, …] }` | Runs in order, substitutes the previous output for `{previous}` and stops on failure. |

Each task can set `cwd`. Relative paths resolve from the session's working directory. The tool looks up all requested agents when the call starts.

### Workflow prompts

| Example | Steps |
| --- | --- |
| `/implement add caching to the session store` | scout → planner → worker |
| `/scout-and-plan refactor model selection` | scout → planner |
| `/implement-and-review validate API input` | worker → reviewer → worker |

## Define an agent

Save a Markdown file with YAML frontmatter in the profile's `agents/` directory, normally `~/.pignull/agent/agents/`. The body is appended to the child's system prompt.

```markdown
---
name: mapper
description: Locate the entry points for a feature
tools: read, grep, find, ls
---

Trace the requested feature. Return the entry points and relevant file paths.
```

Omit `model` to inherit the active model and thinking level. Omit `tools` to use the default tool set.

| Sample | Purpose | Model | Tools |
| --- | --- | --- | --- |
| `scout` | Find code and summarize context | Haiku | read, grep, find, ls, bash |
| `planner` | Plan changes | Sonnet | read, grep, find, ls |
| `reviewer` | Review changes | Sonnet | read, grep, find, ls, bash |
| `worker` | Implement changes | Sonnet | Default tools |

### Project definitions and trust

The default `agentScope` is `"user"`. With `"project"` or `"both"`, the tool looks for the nearest `.pignull/agents/` directory from each task's working directory up to and including the first Git root, or the filesystem root outside a checkout. With `"both"`, project definitions take precedence over user definitions with the same name.

Project definitions can instruct a child to read files or run commands. Only enable them for trusted repositories. Interactive sessions ask for confirmation unless the session trusts the project and the selected definitions come from that project's agent directory. Definitions in other project directories still require confirmation. Noninteractive runs and calls with `confirmProjectAgents: false` skip this prompt.

## Inspect or stop a run

The collapsed view shows live status and recent messages and tool calls. Press **Ctrl+O** to see tasks, tool calls, Markdown results, errors and usage. Child usage includes turns, tokens, cache activity, cost and context size. The parent session tracks its own usage separately.

Press **Escape** to interrupt. Cancellation sends `SIGTERM` to active children, followed by `SIGKILL` after five seconds if needed. Partial output and usage remain in tool details. Startup failures, nonzero exits, signals and provider errors include diagnostics when available.

Single and chained responses sent to the parent model are limited to 50 KiB or 2,000 lines. Parallel tasks each have a separate 50 KiB output budget. Tool details retain the full results.
