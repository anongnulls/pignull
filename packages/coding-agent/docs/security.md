# Run the CLI safely

Model-generated commands, third-party extensions and project files can affect everything the account running `pignull` can access. Tools can read and write files and execute commands without prompting for every action. Files, comments, instructions and tool output can all influence what the model does.

## Choose a working environment

The working folder sets the starting directory for commands and resource discovery. To limit what a process can read, change or contact, enforce restrictions in its operating environment.

| Where you run the CLI | Scope |
|---|---|
| A dedicated user account | Tools inherit the account's permissions and access to available services. |
| A sandbox, container or virtual machine | The CLI and extensions run inside it. Host mounts, forwarded credentials, environment variables and allowed network connections remain accessible. |
| On the host, with selected tools routed to an isolated environment | Only the delegated operations run there. The CLI and other extensions still have host permissions. |

For setup and trade-offs, see [Isolated environments](containerization.md).

An external client such as [Claude Code](subscriptions.md#claude-pro-or-max) uses its own profile, permissions, session storage and network access. `--no-session` controls the agent’s session file. It cannot disable storage by another program. Review [network controls](environment-variables.md#network-controls) before starting a task.

<a id="project-trust"></a>

## Understand project trust

A trust decision controls whether to load project resources. It does not sandbox commands or tell the model which instructions to believe. The default `defaultProjectTrust` setting is `"never"`. Explicit decisions and saved choices can take precedence.

### Resources protected by project trust

The following entries in the working directory trigger a trust check.

- `.pignull/settings.json` and `.pignull/mcp.json`
- `.pignull/extensions`, `.pignull/skills`, `.pignull/prompts` and `.pignull/themes`
- `.pignull/SYSTEM.md` and `.pignull/APPEND_SYSTEM.md`
- Project `.agents/skills` directories up to the enclosing Git root. Outside a Git repository, discovery stops at the working directory. The user-level `~/.agents/skills` directory is excluded.

An empty `.pignull` directory alone does not trigger a trust check. Granting trust permits project settings and resources to load, including executable extensions and configured packages. Package network access is a separate setting. See [Packages](packages.md).

Two kinds of input need separate attention.

- Session selection runs before the project trust check. It consults the project’s `sessionDir` only with saved trust or `--approve`. The `--no-approve` flag overrides saved trust. Use `--session-dir` to choose a directory.
- Context instructions such as `AGENTS.override.md`, `AGENTS.md` and `CLAUDE.md` can load independently of trust. Use `--no-context-files` to skip automatic context file loading.

### How the CLI chooses a trust decision

`--approve` and `--no-approve` override project trust for the current process. Otherwise, when protected resources exist, the CLI checks these sources in order.

1. User-level and command-line extensions can answer the `project_trust` event. The first yes or no response decides.
2. The nearest saved decision for the working directory or a parent directory applies.
3. The global `defaultProjectTrust` setting applies.

An empty project grants no ongoing permission to load executable resources. When protected resources first appear on reload, the CLI checks trust before loading them.

Use `/trust` to change saved decisions. The default trust store is `~/.pignull/agent/trust.json`, or `$PIGNULL_HOME/agent/trust.json` when you set the home override. Trusting a parent also affects descendants without a closer decision.

### Project trust without an interactive prompt

If none of the earlier decisions apply, `"always"` allows protected resources, `"never"` declines them and `"ask"` requests a decision when the interface can show a prompt. In unattended runs without a prompt, `"ask"` declines. Use the command-line flags for an explicit one-time choice in automation.

## Reduce impact and improve recovery

- Restrict files, credentials and network access to what the task needs. Review tools and extensions before enabling them.
- Use a disposable workspace or take a snapshot before significant changes.
- Inspect diffs and command output before applying results to another environment.
- Review sessions before export or sharing. They may include prompts, commands, model responses, source code and sensitive output.

## Report a security issue

See the [repository security policy](../../../SECURITY.md). Keep reports private and provide a minimal reproduction with synthetic data. Omit credentials, raw traces and private session content.
