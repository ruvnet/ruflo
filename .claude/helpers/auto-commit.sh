#!/bin/bash
# Auto-commit helper for Claude Code hooks
# Handles git add, commit, and push in a robust way

set -e

# Colors
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
NC='\033[0m'

# Configuration
MIN_CHANGES=${MIN_CHANGES:-1}
COMMIT_PREFIX=${COMMIT_PREFIX:-"checkpoint"}
# #5176: pushing is opt-in (AUTO_PUSH=true); a local checkpoint never leaves the machine by default.
AUTO_PUSH=${AUTO_PUSH:-false}

log() {
    echo -e "${GREEN}[auto-commit]${NC} $1"
}

warn() {
    echo -e "${YELLOW}[auto-commit]${NC} $1"
}

error() {
    echo -e "${RED}[auto-commit]${NC} $1"
}

# Check if there are changes to commit. Untracked files are not counted: they
# are never staged automatically (#5176).
has_changes() {
    ! git diff --quiet HEAD 2>/dev/null || ! git diff --cached --quiet 2>/dev/null
}

# Count changes to tracked files
count_changes() {
    local staged=$(git diff --cached --numstat | wc -l)
    local unstaged=$(git diff --numstat | wc -l)
    echo $((staged + unstaged))
}

# Main auto-commit function
auto_commit() {
    local message="$1"
    local file="$2"  # Optional specific file

    # Check if in a git repo
    if ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
        error "Not in a git repository"
        return 1
    fi

    # Check for changes. A file named explicitly (file mode) may be new: it counts by itself.
    local change_count
    if [ -n "$file" ] && [ -f "$file" ]; then
        if [ -z "$(git status --porcelain -- "$file")" ]; then
            log "No changes to commit"
            return 0
        fi
        change_count=1
    else
        if ! has_changes; then
            log "No changes to commit"
            return 0
        fi
        change_count=$(count_changes)
    fi
    if [ "$change_count" -lt "$MIN_CHANGES" ]; then
        log "Only $change_count change(s), skipping (min: $MIN_CHANGES)"
        return 0
    fi

    # Stage changes
    if [ -n "$file" ] && [ -f "$file" ]; then
        git add "$file"
        log "Staged: $file"
    else
        # #5176: tracked files only. `git add -A` also staged untracked files,
        # such as a new .env or key file, into an automatic commit.
        git add -u
        log "Staged tracked changes ($change_count files)"
    fi

    # Create commit message
    local branch=$(git branch --show-current)
    local timestamp=$(date -u +%Y-%m-%dT%H:%M:%SZ)

    if [ -z "$message" ]; then
        message="$COMMIT_PREFIX: Auto-commit from Claude Code"
    fi

    # Commit
    if git commit -m "$message

Automatic checkpoint created by Claude Code
- Branch: $branch
- Timestamp: $timestamp
- Changes: $change_count file(s)

🤖 Generated with [Claude Code](https://claude.com/claude-code)" --quiet 2>/dev/null; then
        log "Created commit: $message"

        # Push if enabled
        if [ "$AUTO_PUSH" = "true" ]; then
            if git push origin "$branch" --quiet 2>/dev/null; then
                log "Pushed to origin/$branch"
            else
                warn "Push failed (will retry later)"
            fi
        fi

        return 0
    else
        warn "Commit failed (possibly nothing to commit)"
        return 1
    fi
}

# Batch commit (commits all changes together)
batch_commit() {
    local message="${1:-Batch checkpoint}"
    auto_commit "$message"
}

# Single file commit
file_commit() {
    local file="$1"
    local message="${2:-Checkpoint: $file}"

    if [ -z "$file" ]; then
        error "No file specified"
        return 1
    fi

    if [ ! -f "$file" ]; then
        error "File not found: $file"
        return 1
    fi

    auto_commit "$message" "$file"
}

# Push only (no commit)
push_only() {
    local branch=$(git branch --show-current)

    if git push origin "$branch" 2>/dev/null; then
        log "Pushed to origin/$branch"
    else
        warn "Push failed"
        return 1
    fi
}

# Entry point
case "${1:-batch}" in
    batch)
        batch_commit "$2"
        ;;
    file)
        file_commit "$2" "$3"
        ;;
    push)
        push_only
        ;;
    check)
        if has_changes; then
            echo "Changes detected: $(count_changes) files"
            exit 0
        else
            echo "No changes"
            exit 1
        fi
        ;;
    *)
        echo "Usage: $0 {batch|file|push|check} [args]"
        echo ""
        echo "Commands:"
        echo "  batch [message]     Commit changes to tracked files with optional message"
        echo "  file <path> [msg]   Commit specific file"
        echo "  push                Push without committing"
        echo "  check               Check if there are uncommitted changes"
        exit 1
        ;;
esac
