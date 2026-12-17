# Installing and building `pignull` from source

`pignull` is distributed as source code only. Build it locally from a Git checkout; there are no prebuilt release binaries, published npm packages, or built-in auto-updaters.

`pignull` is a Node.js CLI and terminal agent. Building compiles the workspace packages into an executable CLI bundle (`packages/coding-agent/dist/bundle/cli.js`) and a native clipboard helper (`packages/tui/dist/native/`).

## 1. Prerequisites

### All platforms
- Git and Bash
- `just` **1.59.0**
- Node.js and `npm`. Use the latest security patch for a supported Node.js line. The [December 2026 security fixes](https://nodejs.org/en/blog/vulnerability/december-2026-security-releases) require at least **22.24.0** on 22.x, **24.24.0** on 24.x, or **26.15.0** on 26.x. Newer major releases are also accepted.
- A C compiler (`clang` on macOS, `gcc`/`cc` on Linux)
- Network access during `just install` to fetch locked npm dependencies
- Optional search executables on `PATH`: `rg` (ripgrep) and `fd` (automatic downloads are disabled)

### macOS
- Xcode Command Line Tools (`xcode-select --install`) and `sandbox-exec`

### Linux
- GCC (`build-essential`), `iproute2`, `util-linux`, `strace`
- Unprivileged user and network namespace support (`unshare -Urn`) for `just test-egress`
- On Debian or Ubuntu, install `pkg-config` and `libxcb1-dev` for the native X11 clipboard helper, plus `xvfb` and `xclip` for headless clipboard tests:
  ```sh
  sudo apt-get update
  sudo apt-get install -y --no-install-recommends build-essential iproute2 util-linux strace libxcb1-dev pkg-config xvfb xclip
  ```

## 2. Fresh build and install

Clone the repository and run the locked install, build, and check recipes from the repository root:

```sh
git clone https://github.com/heuraxiom/pignull.git
cd pignull
just install
just check
```

What each recipe runs:
- `just install`: executes `npm ci --ignore-scripts --no-audit --no-fund` (no dependency lifecycle scripts run), invokes `just build`, checks that `packages/coding-agent/dist/bundle/cli.js` is executable, and optionally links the CLI when `PIGNULL_BIN_DIR` is set.
- `just build`: runs `npm run build:offline` to compile all eight workspace packages (`telemetry`, `schema`, `tui` and its native helper, `codemode`, `mcp`, `ai`, `agent`, `coding-agent`) without network access.
- `just check`: runs `just build`, `just audit-privacy`, and `just test-egress` (`PIGNULL_REQUIRE_OS_SANDBOX=1 node scripts/test-egress.mjs`).

### Optional CLI symlink

By default, the build outputs stay in the checkout. Package managers and compilers can use external caches and temporary directories. To expose `pignull` on your `PATH`, pass an unused target directory:

```sh
PIGNULL_BIN_DIR="$HOME/.local/bin" just install
```

- Creates a symlink at `"$PIGNULL_BIN_DIR/pignull"` pointing to `"$PWD/packages/coding-agent/dist/bundle/cli.js"`.
- Refuses to overwrite an existing file or mismatched symlink.
- Keep the checkout directory in place while using the symlink.

## 3. Build outputs and usage

| Output | Path | Usage |
| :--- | :--- | :--- |
| CLI & TUI bundle | `packages/coding-agent/dist/bundle/cli.js` | `node packages/coding-agent/dist/bundle/cli.js` |
| Native clipboard helper (macOS) | `packages/tui/dist/native/darwin-<arch>/darwin-platform.node` | Loaded automatically by TUI |
| Native clipboard helper (Linux) | `packages/tui/dist/native/linux-<arch>/linux-platform-x11.node` | Loaded automatically by TUI |

Common commands from the checkout root:

```sh
# Print version
node packages/coding-agent/dist/bundle/cli.js --version

# List models available to the active profile
node packages/coding-agent/dist/bundle/cli.js --list-models

# Start the interactive TUI with an in-memory session and offline startup
node packages/coding-agent/dist/bundle/cli.js --offline --no-session

# One-shot text or JSON event output
node packages/coding-agent/dist/bundle/cli.js -p "Summarize README.md"
node packages/coding-agent/dist/bundle/cli.js --mode json -p "Summarize README.md"
```

Key environment variables:
- `PIGNULL_HOME` — profile directory override (default: `~/.pignull`). Use a disposable directory for tests.
- `PIGNULL_ALLOW_AMBIENT_AUTH=1` — opts in to ambient host provider env vars, AWS/gcloud credential chains, and host Hugging Face token files (off by default).
- `PIGNULL_STRICT_EGRESS=1` — enables strict allowlist egress filtering on covered Node.js APIs.
- `PIGNULL_ALLOWED_EGRESS_HOSTS` — comma-separated hostnames or suffixes permitted in strict mode.
- `ERR_PIGNULL_EGRESS_BLOCKED` — error code raised when the egress guard rejects a destination.

## 4. Verification

After installing or rebuilding, run:

```sh
just check
node packages/coding-agent/dist/bundle/cli.js --version
```

Individual verification targets:
- `just audit-privacy` — checks manifests, lockfiles, dependencies, palettes, and build artifacts.
- `just test-egress` — exercises runtime egress enforcement inside an OS sandbox (`sandbox-exec` on macOS, `unshare -Urn` + `strace` on Linux).
- Native clipboard helper tests:
  ```sh
  (cd packages/tui && node --test test/native*.test.ts)
  ```

## 5. Updating and rebuilding

Pull updates from Git and rebuild:

```sh
git pull --ff-only
just install
just check
```

When `package-lock.json` is unchanged, `just build` recompiles all packages offline without re-running `npm ci`. For a clean rebuild of compiled outputs:

```sh
npm run clean
just build
```

## 6. Uninstalling

`pignull` does not edit shell RC files, macOS Keychain entries, or LaunchAgents. To uninstall:

1. Exit any running `pignull` processes.
2. Remove the optional CLI symlink if you created one:
   ```sh
   rm -f "${PIGNULL_BIN_DIR:-$HOME/.local/bin}/pignull"
   ```
3. Delete your cloned `pignull` directory.
4. Optionally delete saved profile state (default `~/.pignull` or `$PIGNULL_HOME`):
   ```sh
   rm -rf "${PIGNULL_HOME:-$HOME/.pignull}"
   ```

## 7. Troubleshooting

- **`Refusing to overwrite ...` during `just install`:** Remove the existing entry at `"$PIGNULL_BIN_DIR/pignull"` or point `PIGNULL_BIN_DIR` to an unused directory.
- **Linux clipboard helper compilation fails (`xcb` / `pkg-config`):** Install `pkg-config`, `libxcb1-dev`, and `build-essential`, check `pkg-config --exists xcb`, then run `just build`.
- **Linux native helper tests fail without a display:** Install `xvfb` and `xclip` so `packages/tui/test/native*.test.ts` can run headlessly.
- **Missing `rg` or `fd` at runtime:** Install `ripgrep` and `fd` through your OS package manager and ensure they are on `PATH`.
- **`just test-egress` fails on Linux with namespace errors:** Confirm unprivileged `unshare -Urn` is permitted by your kernel and AppArmor configuration and that `iproute2` and `strace` are installed.
