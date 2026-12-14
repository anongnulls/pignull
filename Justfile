set shell := ["bash", "-euo", "pipefail", "-c"]
set default-list := true

# Install locked dependencies and build locally. External destinations are optional.
install:
    #!/usr/bin/env bash
    set -euo pipefail
    npm ci --ignore-scripts --no-audit --no-fund
    just build
    cli="$PWD/packages/coding-agent/dist/bundle/cli.js"
    test -x "$cli"
    if [[ -n "${PIGNULL_BIN_DIR:-}" ]]; then
        link="$PIGNULL_BIN_DIR/pignull"
        mkdir -p "$PIGNULL_BIN_DIR"
        if [[ ! -L "$link" || "$(readlink "$link")" != "$cli" ]]; then
            if [[ -e "$link" || -L "$link" ]]; then
                echo "Refusing to overwrite $link" >&2
                exit 1
            fi
            ln -s "$cli" "$link"
            echo "Linked $link to $cli"
        fi
    fi

# Build the workspace packages, native helper and CLI/RPC bundle.
build:
    npm run build:offline

# Check manifests, source files, lockfiles and built assets.
audit-privacy:
    node scripts/audit-privacy.mjs

# Test local startup and request handling in an OS sandbox.
test-egress:
    PIGNULL_REQUIRE_OS_SANDBOX=1 node scripts/test-egress.mjs

# Merge a release tag or full commit SHA for local review.
sync-upstream ref:
    #!/usr/bin/env bash
    set -euo pipefail
    REF={{ quote(ref) }}
    if [[ "$REF" =~ ^[0-9a-fA-F]{40}$ ]]; then
      node scripts/sync-upstream.mjs --sha "$REF"
    else
      node scripts/sync-upstream.mjs "$REF"
    fi

# Build and run the static and runtime checks.
check: build audit-privacy test-egress
