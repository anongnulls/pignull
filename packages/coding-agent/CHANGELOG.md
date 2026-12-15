# Changelog

## [1.9.1] - 2026-12-10

### Added

- Local-first, zero-egress runtime firewall across `fetch`, `WebSocket`, `http`, `https`, `http2`, `net`, `tls`, `dgram`, `dns`, and `worker_threads.Worker`, with strict allowlist mode (`PIGNULL_STRICT_EGRESS=1` and `PIGNULL_ALLOWED_EGRESS_HOSTS`).
- Isolated home directory layout under `~/.pignull` (`PIGNULL_HOME`) with isolated provider homes, isolated stdio MCP server homes, and isolated macOS file keychain provisioning for `claude-code` (`pignull auth login claude-code`).
- Switchable pure monochrome default terminal themes (`mono-dark` and `mono-light`) with live OS/terminal appearance tracking, ANSI child-output grayscale remapping, and preserved alternate themes.

### Changed

- Ambient host provider API keys and cloud credential chains are ignored by default and require explicit opt-in via `PIGNULL_ALLOW_AMBIENT_AUTH=1`.
- Built-in shell and command execution tools keep real host `HOME` while stripping ambient provider and cloud secrets by default.
- Source-only local build and verification workflow via `just install`, `just build`, `just audit-privacy`, `just test-egress`, and `just check`.
