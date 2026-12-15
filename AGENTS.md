# pignull

## Build, verify, and run

Requires Git, Bash, `just` 1.59.0, a [patched Node.js release](docs/INSTALL.md#all-platforms) (CI uses 22.24.0), `npm`, and a C compiler (`clang` / Xcode CLT + `sandbox-exec` on macOS; `gcc`, `iproute2`, `util-linux`, `strace`, `pkg-config`, `libxcb1-dev`, plus `xvfb` and `xclip` for native helper tests on Debian/Ubuntu).

```sh
git clone https://github.com/tenignull/pignull.git
cd pignull
just install
just check
node packages/coding-agent/dist/bundle/cli.js --version
```

- CLI bundle: `packages/coding-agent/dist/bundle/cli.js`
- Interactive TUI (in-memory, offline startup): `node packages/coding-agent/dist/bundle/cli.js --offline --no-session`
- Optional CLI symlink on install: `PIGNULL_BIN_DIR="$HOME/.local/bin" just install` (fails if target already exists; keep checkout in place)
- Subsequent offline rebuilds: `just build`
- Full install and troubleshooting guide: [docs/INSTALL.md](docs/INSTALL.md)

## Runtime environment variables

- `PIGNULL_HOME`: overrides the default `~/.pignull` profile directory (use a temporary directory when testing)
- `PIGNULL_ALLOW_AMBIENT_AUTH=1`: opts in to ambient host provider env vars, AWS/gcloud credential chains, and host Hugging Face token files (off by default)
- `PIGNULL_STRICT_EGRESS=1`: limits covered Node.js outbound requests to loopback and `PIGNULL_ALLOWED_EGRESS_HOSTS`
- `PIGNULL_ALLOWED_EGRESS_HOSTS`: comma-separated hostnames or suffixes allowed in strict mode
- `PIGNULL_OFFLINE=1`: suppresses startup network operations
- `PIGNULL_REQUIRE_OS_SANDBOX=1`: requires OS-level sandbox enforcement during `just test-egress`
- `ERR_PIGNULL_EGRESS_BLOCKED`: error code thrown when the egress guard blocks a request

## Project conventions

- Keep profile state, spawned `claude-code` homes (`$PIGNULL_HOME/providers/claude`, signed in via `pignull auth login claude-code` with an isolated macOS `isolated.keychain-db` inside its synthetic `HOME`), and local stdio MCP homes (`$PIGNULL_HOME/mcp/<server>`) isolated under `PIGNULL_HOME`; do not read `~/.pi`, ambient host credentials, or other tool dotdirs automatically.
- Preserve both the default monochrome terminal theme and user-selectable alternate themes across restarts.
- Keep `just check` passing after edits and avoid exposing credentials, session transcripts, or local paths in issues or commits. See [PRIVACY_AUDIT.md](PRIVACY_AUDIT.md) and [SECURITY.md](SECURITY.md).
