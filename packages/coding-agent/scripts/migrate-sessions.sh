#!/usr/bin/env bash
#
# Move misplaced session logs into project directories under the selected profile.
# Usage: ./migrate-sessions.sh [--dry-run]

set -e
umask 077

DRY_RUN=false
case "$#:${1:-}" in
    0:) ;;
    1:--dry-run)
        DRY_RUN=true
        echo "Dry run mode - no files will be moved"
        echo
        ;;
    1:--help|1:-h)
        echo "Usage: migrate-sessions.sh [--dry-run]"
        echo "Reads PIGNULL_HOME/agent or PIGNULL_CODING_AGENT_DIR (default: ~/.pignull/agent)."
        exit 0
        ;;
    *)
        echo "Usage: migrate-sessions.sh [--dry-run]" >&2
        exit 2
        ;;
esac

if [[ -n "${PIGNULL_HOME:-}" ]]; then
    AGENT_DIR="$PIGNULL_HOME/agent"
else
    AGENT_DIR="${PIGNULL_CODING_AGENT_DIR:-${HOME:?}/.pignull/agent}"
fi
case "$AGENT_DIR" in
    '~') AGENT_DIR="${HOME:?}" ;;
    '~/'*) AGENT_DIR="${HOME:?}/${AGENT_DIR:2}" ;;
    /*) ;;
    *) AGENT_DIR="$PWD/$AGENT_DIR" ;;
esac
if [[ -L "$AGENT_DIR" || -L "$AGENT_DIR/sessions" ]]; then
    echo "Refusing to migrate through a linked directory" >&2
    exit 1
fi

# Find all .jsonl files directly in agent dir (not in subdirectories)
shopt -s nullglob
files=("$AGENT_DIR"/*.jsonl)
shopt -u nullglob

if [[ ${#files[@]} -eq 0 ]]; then
    echo "No session files found in $AGENT_DIR"
    exit 0
fi

if ! command -v jq >/dev/null; then
    echo "Session migration requires jq" >&2
    exit 1
fi

echo "Found ${#files[@]} session file(s) to migrate"
echo

migrated=0
failed=0

for file in "${files[@]}"; do
    filename=${file##*/}

    # Read first line and extract cwd using jq
    if [[ -L "$file" || ! -f "$file" ]] || ! first_line=$(head -n 1 "$file" 2>/dev/null); then
        echo "SKIP: $filename - cannot read file"
        ((++failed))
        continue
    fi

    # Parse JSON and extract cwd
    if ! cwd=$(printf '%s\n' "$first_line" | jq -r 'select((.type // "session") == "session") | .cwd | strings' 2>/dev/null); then
        echo "SKIP: $filename - invalid JSON"
        ((++failed))
        continue
    fi

    if [[ -z "$cwd" ]]; then
        echo "SKIP: $filename - no cwd in session header"
        ((++failed))
        continue
    fi

    # Encode cwd: remove leading slash, replace slashes with dashes, wrap with --
    encoded=$(printf '%s\n' "$cwd" | sed 's|^[/\\]||' | sed 's|[/:\\]|-|g')
    encoded="--${encoded}--"

    target_dir="$AGENT_DIR/sessions/$encoded"
    target_file="$target_dir/$filename"

    if [[ -L "$target_dir" || -L "$target_file" || -e "$target_file" ]]; then
        echo "SKIP: $filename - target already exists"
        ((++failed))
        continue
    fi

    echo "MIGRATE: $filename"
    echo "    cwd: $cwd"
    echo "    to:  $target_dir/"

    if [[ "$DRY_RUN" == false ]]; then
        mkdir -p "$target_dir"
        mv -n "$file" "$target_file"
    fi

    ((++migrated))
    echo
done

echo "---"
echo "Migrated: $migrated"
echo "Skipped:  $failed"

if [[ "$DRY_RUN" == true && $migrated -gt 0 ]]; then
    echo
    echo "Run without --dry-run to perform the migration"
fi
