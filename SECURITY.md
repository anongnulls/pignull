# Security Policy

## Reporting a vulnerability or unexpected network activity

Report security vulnerabilities, credential exposures, or unexpected outbound network behavior privately via GitHub's Private Vulnerability Reporting on the [repository security page](https://github.com/tenignull/pignull/security).

**Text-only reporting policy:** Submit plain text only. Reports containing external links, uploaded images/screenshots, or binary attachments will not be opened or processed.

Include:
- The commit SHA or version (`node packages/coding-agent/dist/bundle/cli.js --version`) and your OS / Node.js version
- Affected command or mode (TUI, `-p`, JSON, RPC, or SDK)
- Minimal plain-text reproduction steps using a synthetic workspace, expected behavior, and observed behavior

Do not include personal paths, real repositories, API keys, OAuth tokens, raw session transcripts, or full packet captures. If a credential may have been exposed, rotate or revoke it immediately with the provider.

## Source integrity verification

`pignull` is distributed **100% source-only** from `https://github.com/tenignull/pignull` with zero prebuilt binaries and no official npm, PyPI, crates.io, or Homebrew packages. Verify Git commits and release/baseline tags locally using `git verify-commit` and `git verify-tag` against the maintainer SSH signing key fingerprint:

`SHA256:yJPC2aYXhYq53vJzoT/TAvcXEIQxAEfV1hEb5jPm0Fs`

Do not rely on unsigned GitHub `/archive/*.tar.gz` downloads.

## Operational precautions

- Isolate test runs with a temporary `PIGNULL_HOME`. Protect `~/.pignull` and its backups because `auth.json` and `sessions/` can contain credentials and conversation history.
- Treat untrusted repositories, project instructions, tool outputs, extensions, and MCP servers as untrusted input—extensions and shell tools execute with your OS user's permissions.
- The built-in egress guard covers Node.js networking APIs inside the process; external child processes, native binaries, and local proxies require OS-level sandboxing or a dedicated account/VM if you need hard network containment. See [PRIVACY_AUDIT.md](PRIVACY_AUDIT.md) for details.
