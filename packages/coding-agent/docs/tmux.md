# Run pignull in tmux

When `Shift+Enter` and plain `Enter` produce the same result, check the terminal outside tmux first. If modified keys work there, enable extended keys in tmux. The CLI requests extended-key reporting when the terminal does not provide the Kitty keyboard protocol directly.

## Enable extended keys

Check your version with `tmux -V`. For tmux 3.5 or newer, add both lines below to `~/.tmux.conf`.

```tmux
set -g extended-keys on
set -g extended-keys-format csi-u
```

For tmux 3.2 through 3.4, add only the first line. These versions use the xterm `modifyOtherKeys` format. If you have an earlier version, upgrade tmux or run the CLI outside tmux.

## Verify modified keys

From a shell outside tmux, start a separate server for testing. Choose another socket name if you already have a server called `keycheck`. This leaves existing sessions running.

```bash
tmux -L keycheck new-session
```

Run `pignull` in that session. With the default keybindings, check that each input has the expected effect.

1. `Shift+Enter` inserts a new line in the editor.
2. `Enter` submits the prompt.
3. During a response, `Alt+Enter` queues a follow-up on macOS and Linux. Windows and WSL use `Ctrl+Q`.

Use `/hotkeys` to check your active shortcuts. Exit the CLI and the test shell when finished. To apply the updated configuration to your usual server, run `tmux source-file ~/.tmux.conf` in a shell on that server.

If keys still arrive as plain `Enter`, see [Configure your terminal](terminal-setup.md). If fragments like `c0c/0c0c/0c0c` appear at startup with tmux 3.6, see [tmux issue 4749](https://github.com/tmux/tmux/issues/4749) and try a newer version.
