# pignull

> **Independent Fork & Non-Affiliation:** `pignull` is an independent MIT-licensed fork of [earendil-works/pi](https://github.com/earendil-works/pi). It is **not** affiliated with, endorsed by, or sponsored by **Earendil Inc.** or any third-party AI provider. See [NOTICE](NOTICE) and [THIRD_PARTY_LICENSES.txt](THIRD_PARTY_LICENSES.txt).
>
> **100% Source-Only / Zero Prebuilt Binaries / No Official npm, PyPI, crates.io, or Homebrew Packages:** The only canonical source is `https://github.com/heuraxiom/pignull`. Never install prebuilt binaries or third-party registry packages claiming to be `pignull`. Verify signed Git commits and tags locally with `git verify-commit` / `git verify-tag` against SSH signing key fingerprint `SHA256:yJPC2aYXhYq53vJzoT/TAvcXEIQxAEfV1hEb5jPm0Fs` (do not rely on GitHub's unsigned `/archive/*.tar.gz` downloads).

Before building, [verify the baseline tag and current commit](SECURITY.md#verify-a-fresh-clone).

A Node.js coding agent for interactive terminal sessions, one-shot prompts, JSON event streams, RPC subprocesses, and embedded SDK sessions.

## Install and build from source

Requirements:
- Git, Bash, `just` 1.59.0, a [patched Node.js release](docs/INSTALL.md#all-platforms) (CI uses 22.24.0), `npm`, and a C compiler (`clang` on macOS, `gcc` on Linux).
- macOS: Xcode Command Line Tools and `sandbox-exec`.
- Linux: GCC, `iproute2`, `util-linux`, `strace`, and unprivileged user/network namespaces for runtime tests; on Debian/Ubuntu, also `pkg-config` and `libxcb1-dev` for the native clipboard helper (plus `xvfb` and `xclip` for native clipboard tests).

```sh
git clone https://github.com/heuraxiom/pignull.git
cd pignull
just install
just check
node packages/coding-agent/dist/bundle/cli.js --version
```

- `just install` installs locked dependencies (`npm ci --ignore-scripts --no-audit --no-fund`) and builds the workspace from source.
- `just build` rebuilds all workspace packages and the native clipboard helper offline.
- `just check` runs the build, static audit, and sandboxed runtime checks.

Run the CLI directly via `node packages/coding-agent/dist/bundle/cli.js`, or set `PIGNULL_BIN_DIR` (for example `PIGNULL_BIN_DIR="$HOME/.local/bin" just install`) to create a `pignull` symlink pointing into your checkout. See [docs/INSTALL.md](docs/INSTALL.md) for detailed installation, linking, rebuild, and troubleshooting steps.

## Quick start

```sh
node packages/coding-agent/dist/bundle/cli.js --list-models
node packages/coding-agent/dist/bundle/cli.js --offline --no-session
```

- A fresh profile without a configured provider prints `No models available` for `--list-models`.
- Inside the interactive TUI, use `/model` to pick a model, `/settings` to adjust themes and options, and `/login` to connect an account.
- Use `-p "<prompt>"` for one-shot text output, `--mode json` for structured event streams, or `--mode rpc` for line-delimited JSON subprocess control (see [packages/coding-agent/docs/rpc.md](packages/coding-agent/docs/rpc.md)).
- This fork removes the desktop/web UIs, hosted gateway, hosted session viewer, and automatic binary downloads for `rg`/`fd` (install `rg` and `fd` via your system package manager if you want built-in search tools).
- Subscription integrations (Claude Code, ChatGPT/Codex, Kimi Code, Meta Muse, xAI, plus user-configured GitHub Copilot and Google AI Ultra) are documented in [packages/coding-agent/docs/subscriptions.md](packages/coding-agent/docs/subscriptions.md).
- GitHub Copilot `/login github-copilot` does not embed upstream or editor OAuth client IDs and requires your own GitHub OAuth app client ID via `PIGNULL_GITHUB_COPILOT_CLIENT_ID`; see [packages/coding-agent/docs/subscriptions.md#github-copilot](packages/coding-agent/docs/subscriptions.md#github-copilot).
- To use Claude Code with an isolated profile, sign in with `node packages/coding-agent/dist/bundle/cli.js auth login claude-code` (or `pignull auth login claude-code` if linked; on macOS this automatically provisions and unlocks an isolated file keychain `isolated.keychain-db` inside the synthetic `$PIGNULL_HOME/providers/claude` profile) and start with `node packages/coding-agent/dist/bundle/cli.js --provider claude-code --model sonnet`. The direct [Anthropic API provider](packages/ai/src/providers/anthropic.ts) uses separate API billing.
- Google AI Ultra requires your own approved Google Desktop OAuth client passed via `PIGNULL_GOOGLE_AI_ULTRA_CLIENT_ID` and `PIGNULL_GOOGLE_AI_ULTRA_CLIENT_SECRET`; see [packages/coding-agent/docs/subscriptions.md#google-ai-ultra-plan](packages/coding-agent/docs/subscriptions.md#google-ai-ultra-plan).

## Profiles, network controls, and privacy

Profile state defaults to `~/.pignull` and can be redirected with `PIGNULL_HOME` before launch. Ambient host provider API-key/OAuth variables and host cloud or Hugging Face credential files (`~/.aws`, `~/.config/gcloud`, `~/.cache/huggingface`) are ignored by default; store credentials in `$PIGNULL_HOME/agent/auth.json` via `/login`, or set `PIGNULL_ALLOW_AMBIENT_AUTH=1` to opt in. Spawned Claude Code sessions and local stdio MCP servers run with bare isolated `HOME`/`XDG_*` directories under `$PIGNULL_HOME/providers/` and `$PIGNULL_HOME/mcp/`.

Sending prompts or enabling tools, MCP servers, or external clients transmits conversation context and tool data to the configured provider or target service. See [PRIVACY_AUDIT.md](PRIVACY_AUDIT.md) for the network inventory, strict egress flags (`PIGNULL_STRICT_EGRESS=1`, `PIGNULL_ALLOWED_EGRESS_HOSTS`), and automated check scope. Report security or privacy issues through the guidance in [SECURITY.md](SECURITY.md).

## License and upstream baseline

`pignull` is an [MIT-licensed](LICENSE) fork of [earendil-works/pi](https://github.com/earendil-works/pi), rooted at upstream baseline `pi-baseline` (`6e1bc6f77f8096a431f6e41fe9d193eb67a73ade`) with a scrubbed repository history.

[Agent guide](AGENTS.md) · [Architecture](ARCHITECTURE.md) · [Contributing](CONTRIBUTING.md) · [Notice](NOTICE) · [Security](SECURITY.md) · [Third-party licenses](THIRD_PARTY_LICENSES.txt)
