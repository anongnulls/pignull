# Configure shell commands

The built-in `bash` tool and the editor's `!` and `!!` commands each start a new non-interactive shell. An alias or environment change made in one command disappears when that process exits. To reuse setup across commands, put it in `shellCommandPrefix`.

Edit the settings file in your agent directory. The default is `~/.pignull/agent/settings.json`. If you set `PIGNULL_HOME`, use `$PIGNULL_HOME/agent/settings.json`. Merge the settings below into your existing JSON and run `/reload`.

## Choose a Bash executable

If you set `shellPath`, the file must exist. Without an override, the CLI looks for `/bin/bash`, `bash` on `PATH` and finally `sh` on Unix. On native Windows it looks for Git Bash and then `bash.exe` on `PATH`. See [Windows](windows.md) for the full search order and the optional PowerShell tool.

To select a specific installation, provide the path to its executable.

```json
{
  "shellPath": "/usr/local/bin/bash"
}
```

For a Windows path, use forward slashes or double each backslash.

```json
{
  "shellPath": "C:\\cygwin64\\bin\\bash.exe"
}
```

## Run setup before every Bash command

The prefix and the requested command run in the same process, separated by a newline. Keep the prefix fast and free of interactive prompts. For example, to set an environment variable for every command, add this setting.

```json
{
  "shellCommandPrefix": "export CI=1"
}
```

The optional `powershell` tool uses its own shell. An extension that replaces shell operations may also define its own setup.

## Enable Bash aliases

Non-interactive Bash leaves alias expansion off by default. Keep the aliases you need in a dedicated Bash file, for example `~/.pignull/agent/aliases.bash`.

```bash
alias ll='ls -la'
alias gs='git status --short'
```

Use the following prefix to enable expansion and source that file. Adjust the file path if you chose a different directory.

```json
{
  "shellCommandPrefix": "shopt -s expand_aliases\nsource ~/.pignull/agent/aliases.bash"
}
```

After `/reload`, enter `!ll` in the editor. It should show the same listing as `!ls -la`. If Bash reports that `shopt` is missing, verify that `shellPath` points to Bash and that the CLI has not fallen back to `sh`. If the command hangs, check the prefix and any sourced files for prompts or interactive shell startup code.

See [Shell settings](settings.md#shell) for the complete setting definitions.
