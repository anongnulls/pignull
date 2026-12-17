# Run pignull on Android with Termux

[Termux](https://termux.dev/) provides a shell and tools for Android. The CLI has Termux-specific handling for terminal resizing and clipboard text. Whether the source build works on your device also depends on the available Node.js packages and architecture.

## Build from source

Install [Termux](https://github.com/termux/termux-app#installation) and open a new shell. Keep the checkout in the Termux home directory. Android shared storage can restrict executable files and symbolic links.

```bash
pkg update
pkg install nodejs git bash just
node -p 'process.platform + " " + process.version'
npm --version
```

Check that Node.js reports `android` and a [supported patch level](../../../docs/INSTALL.md#all-platforms), and that npm is available. If npm is missing, install the npm package supplied by your Termux repository. The native desktop terminal helpers target other platforms.

Follow the [source build instructions](../../../README.md). For example, from a directory where you want to keep the checkout, run the following commands.

```bash
git clone https://github.com/heuraxiom/pignull
cd pignull
PIGNULL_BIN_DIR="$HOME/.pignull/bin" just install
export PATH="$HOME/.pignull/bin:$PATH"
pignull --version
```

The `PATH` change applies to the current shell. Keep the source checkout because the command links to it. If the shell cannot find `pignull`, try `command -v pignull` and check the link directory. From the repository root, `node packages/coding-agent/dist/bundle/cli.js --version` tests the built CLI directly.

Change to your working directory and run `pignull`. Continue with the [Quickstart](quickstart.md) to choose a model and run a task.

## Access Android shared storage

Grant access only when a task requires it. Tools and shell commands run with Termux's storage permissions.

```bash
termux-setup-storage
```

Approve the Android permission request and look for the links under `~/storage/`. A typical shared storage path is `/storage/emulated/0`. If a path reports permission denied, check the app permissions and try the corresponding link under `~/storage/`.

## Use the Android clipboard

For optional clipboard support, install the [Termux:API app](https://github.com/termux/termux-api#installation) from the same source as Termux. Then install its command-line tools.

```bash
pkg install termux-api
command -v termux-clipboard-get
command -v termux-clipboard-set
```

The CLI uses `termux-clipboard-set` to copy text and `termux-clipboard-get` to paste it. This integration handles text only. To test it, copy a short, harmless line on Android and use the clipboard-paste shortcut listed by `/hotkeys`. If it fails, verify that both the app and the command-line tools are installed and that Termux is in the foreground.

## Add Termux-specific instructions

If a task needs Android-specific guidance, add it to your agent directory's `AGENTS.md` file, which defaults to `~/.pignull/agent/AGENTS.md`. For example, you can explain your preferences for shared storage and Android apps.

```markdown
- Use Termux on Android for shell commands.
- Access shared storage under ~/storage/ only when the task calls for it.
- Use termux-open-url to open a web address on the device when requested.
- Use termux-open to open a local file in an Android app when requested.
```

Run `/reload` after changing the file during an active session.
