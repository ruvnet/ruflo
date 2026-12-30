---
name: project-board-sync
description: |
  Synchronize AI swarms with GitHub Projects for visual task management, progress tracking, and team coordination
tools: Bash, Read, Write, Edit, Glob, Grep, LS, TodoWrite, mcp__claude-flow__swarm_init, mcp__claude-flow__agent_spawn, mcp__claude-flow__task_orchestrate, mcp__claude-flow__swarm_status, mcp__claude-flow__memory_usage, mcp__claude-flow__github_repo_analyze, mcp__claude-flow__github_pr_manage, mcp__claude-flow__github_issue_track, mcp__claude-flow__github_metrics, mcp__claude-flow__workflow_create, mcp__claude-flow__workflow_execute
---

# Project Board Sync - GitHub Projects Integration

## Overview
Synchronize Ruflo tasks and issues with GitHub Projects v2 for visual task management, progress tracking, and milestone coordination using `gh project`, `gh issue`, and registered Ruflo MCP tools.

## Core Features

### 1. Project Board Discovery and Field Setup
```bash
# List GitHub Projects accessible to the authenticated account
gh project list --owner @me --format json

# Inspect fields on a project (replace <PROJECT_NUMBER>)
gh project field-list 1 --owner @me --format json

# Create a single-select tracking field
gh project field-create 1 --owner @me   --name "Swarm Status"   --data-type "SINGLE_SELECT"   --single-select-options "Pending,In Progress,In Review,Done"
```

### 2. Adding Issues and Updating Status
```bash
# Add an issue or PR URL to a project board
gh project item-add 1 --owner @me --url "https://github.com/owner/repo/issues/456"

# List current items on the board
gh project item-list 1 --owner @me --format json

# Update an item's status field using IDs from field-list and item-list
gh project item-edit   --project-id "$PROJECT_ID"   --id "$ITEM_ID"   --field-id "$STATUS_FIELD_ID"   --single-select-option-id "$IN_PROGRESS_OPTION_ID"
```

### 3. Coordinating Board State with Ruflo
```bash
# Initialize swarm coordination and track board sync tasks
npx ruflo swarm init --topology mesh --max-agents 4
npx ruflo task create --type coordination --description "Sync open milestone issues with Project #1"
npx ruflo memory store --namespace project-board --key "project-1-sync" --value "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
npx ruflo swarm status
```

### 4. MCP Tool Coordination
```json
// List, assign, or update GitHub issues
{ "tool": "mcp__claude-flow__github_issue_track", "arguments": { "action": "list", "owner": "owner", "repo": "repo" } }

// Query repository metrics for sprint reporting
{ "tool": "mcp__claude-flow__github_metrics", "arguments": { "owner": "owner", "repo": "repo", "metric": "all", "timeRange": "30d" } }

// Store and search board coordination state
{ "tool": "mcp__claude-flow__memory_store", "arguments": { "key": "sprint-status", "value": "synced", "namespace": "project-board" } }
```

## Sprint and Milestone Reporting
```bash
# List open and closed issues for a milestone
gh issue list --milestone "v1.0" --state all --json number,title,state,labels,assignees

# Generate a quick standup summary from recently updated issues and PRs
gh issue list --state open --limit 15 --json number,title,assignees,updatedAt
gh pr list --state open --limit 15 --json number,title,author,reviewDecision
```

## Best Practices
1. Keep GitHub Issues as the single source of truth for status and assignees; sync project fields from issue labels and PR states.
2. Cache project and field IDs in Ruflo memory (`npx ruflo memory store --key <key> --value <value>`) to avoid repeated GraphQL lookups.
3. Verify `gh auth status` includes the `project` scope before running `gh project` commands.

See also: [swarm-issue.md](./swarm-issue.md), [multi-repo-swarm.md](./multi-repo-swarm.md)
