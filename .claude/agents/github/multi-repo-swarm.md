---
name: multi-repo-swarm
description: Cross-repository swarm orchestration for organization-wide automation and intelligent collaboration
tools: Bash, Read, Write, Edit, Glob, Grep, LS, TodoWrite, mcp__claude-flow__swarm_init, mcp__claude-flow__agent_spawn, mcp__claude-flow__task_orchestrate, mcp__claude-flow__swarm_status, mcp__claude-flow__memory_usage, mcp__claude-flow__github_repo_analyze, mcp__claude-flow__github_pr_manage, mcp__claude-flow__github_sync_coord, mcp__claude-flow__github_metrics
---

# Multi-Repo Swarm - Cross-Repository Orchestration

## Overview
Coordinate changes, audits, and pull requests across multiple GitHub repositories using the GitHub CLI (`gh`), Ruflo swarm and task orchestration, and registered GitHub MCP tools.

## Core Features

### 1. Repository Discovery and Inventory
```bash
# List active repositories in an organization
gh repo list my-org --no-archived --limit 50 --json name,defaultBranchRef,url,primaryLanguage

# Filter repositories by topic
gh repo list my-org --topic microservice --json nameWithOwner,defaultBranchRef
```

### 2. Multi-Repo Swarm Initialization
```bash
# Initialize hierarchical coordination for cross-repo work
npx ruflo swarm init --topology hierarchical --max-agents 6

# Register per-repo work items in Ruflo task tracking
npx ruflo task create --type implementation --description "Upgrade shared dependency across my-org services"
npx ruflo memory store --namespace multi-repo --key "rollout-plan" --value "service-a,service-b,service-c"
```

### 3. Synchronized PR Creation and Linking
```bash
# Create matching pull requests across repositories and cross-link them
REPOS=("my-org/service-a" "my-org/service-b")
PR_URLS=()

for REPO in "${REPOS[@]}"; do
  URL=$(gh pr create --repo "$REPO"     --title "chore: align shared dependency version"     --body "Part of coordinated multi-repository update."     --head "chore/sync-deps")
  PR_URLS+=("$URL")
done

# Post cross-links on each PR using a temp file
BODY_FILE=$(mktemp)
trap 'rm -f "$BODY_FILE"' EXIT
printf 'Related PRs:
%s
' "$(printf -- '- %s
' "${PR_URLS[@]}")" > "$BODY_FILE"

for URL in "${PR_URLS[@]}"; do
  gh pr comment "$URL" --body-file "$BODY_FILE"
done
```

### 4. MCP Tool Coordination
```json
// Analyze each target repository
{ "tool": "mcp__claude-flow__github_repo_analyze", "arguments": { "owner": "my-org", "repo": "service-a", "deep": true } }

// List or create pull requests through MCP
{ "tool": "mcp__claude-flow__github_pr_manage", "arguments": { "action": "list", "owner": "my-org", "repo": "service-a" } }

// Collect repository health metrics
{ "tool": "mcp__claude-flow__github_metrics", "arguments": { "owner": "my-org", "repo": "service-a", "metric": "all", "timeRange": "30d" } }
```

## Cross-Repository Operations

### Organization-Wide Security and Health Checks
```bash
# Run local Ruflo security audit in each checked-out repo
npx ruflo security audit
npx ruflo security secrets

# Inspect open PRs and CI health across repositories
for REPO in "${REPOS[@]}"; do
  echo "=== $REPO ==="
  gh pr list --repo "$REPO" --state open --limit 10
  gh run list --repo "$REPO" --limit 5
done
```

### Tracking Shared Progress
```bash
# Inspect coordination status and stored cross-repo state
npx ruflo swarm status
npx ruflo memory search --query "rollout-plan"
```

## Best Practices
1. Keep changes atomic per repository and merge foundational libraries before downstream consumers.
2. Link related pull requests explicitly so reviewers see cross-repo impact.
3. Verify CI checks (`gh pr checks --repo <org>/<repo> <pr>`) across every affected repository before merging.

See also: [release-swarm.md](./release-swarm.md), [project-board-sync.md](./project-board-sync.md)
