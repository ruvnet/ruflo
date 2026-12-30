---
name: github-project-management
title: GitHub Project Management
version: 2.0.0
category: github
description: Comprehensive GitHub project management with swarm-coordinated issue tracking, project board automation, and sprint planning
author: Claude Code
tags:
  - github
  - project-management
  - issue-tracking
  - project-boards
  - sprint-planning
  - agile
  - swarm-coordination
difficulty: intermediate
prerequisites:
  - GitHub CLI (gh) installed and authenticated
  - ruv-swarm or claude-flow MCP server configured
  - Repository access permissions
tools_required:
  - mcp__github__*
  - mcp__claude-flow__*
  - Bash
  - Read
  - Write
  - TodoWrite
related_skills:
  - github-pr-workflow
  - github-release-management
  - sparc-orchestrator
estimated_time: 30-45 minutes
---

# GitHub Project Management Skill

> **Coordinated Project Management**: Manage GitHub Issues, Milestones, and Projects v2 boards using the GitHub CLI (`gh`), shipped Ruflo CLI commands, and registered MCP tools.

## Security Considerations (read first)

When passing issue titles, bodies, or comments through shell scripts, always pass values via environment variables and `--body-file` (or `.claude/helpers/github-safe.js`) instead of interpolating untrusted text directly into shell arguments.

---

## Quick Start

### Issue Triage and Swarm Task Setup
```bash
# Inspect open unlabeled issues with gh CLI
gh issue list --state open --json number,title,labels   --jq '.[] | select((.labels | length) == 0)'

# Fetch a specific issue and track work in Ruflo
ISSUE_DATA=$(gh issue view 456 --json title,body,labels,comments,assignees)
npx ruflo hooks pre-task --description "Triage and implement GitHub issue #456"
npx ruflo swarm init --topology mesh --max-agents 4
npx ruflo task create --type implementation --description "Resolve issue #456"
npx ruflo memory store --namespace project-management --key "issue-456" --value "$ISSUE_DATA"
```

### GitHub Projects v2 Board Management
```bash
# List available GitHub Projects
gh project list --owner @me --format json

# Add an issue to a project board
gh project item-add 1 --owner @me --url "https://github.com/owner/repo/issues/456"

# Create a tracking field on the board
gh project field-create 1 --owner @me   --name "Swarm Status"   --data-type "SINGLE_SELECT"   --single-select-options "Pending,In Progress,In Review,Done"

# List board items and fields to update status with gh project item-edit
gh project field-list 1 --owner @me --format json
gh project item-list 1 --owner @me --format json
```

---

## Core Workflows

### 1. Issue Decomposition and Progress Updates
```bash
# Track subtasks in Ruflo
npx ruflo task create --type implementation --description "Write failing regression test for #456"
npx ruflo task create --type implementation --description "Implement minimal fix for #456"
npx ruflo task list

# Post checklist progress back to the GitHub issue safely
BODY_FILE=$(mktemp)
trap 'rm -f "$BODY_FILE"' EXIT
cat <<'EOF' > "$BODY_FILE"
### Progress Update
- [x] Added reproduction test
- [x] Implemented fix
- [ ] Opened linked PR
EOF

gh issue comment 456 --body-file "$BODY_FILE"
npx ruflo hooks post-task --task-id "issue-456"
```

### 2. Milestone and Sprint Tracking
```bash
# Check open and closed issues in a milestone
gh issue list --milestone "v1.0" --state all --json number,title,state,labels,assignees

# Update issue labels and milestone
gh issue edit 456 --add-label "in-progress" --milestone "v1.0"

# Review open PRs tied to the current sprint
gh pr list --state open --json number,title,author,reviewDecision,updatedAt
```

### 3. Safe GitHub Actions Issue Automation
```yaml
# .github/workflows/issue-triage.yml
name: Issue Triage
on:
  issues:
    types: [labeled]

jobs:
  triage:
    runs-on: ubuntu-latest
    permissions:
      issues: write
    steps:
      - uses: actions/checkout@v4
      - name: Acknowledge ready label
        env:
          GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}
          ISSUE_NUMBER: ${{ github.event.issue.number }}
          LABEL_NAME: ${{ github.event.label.name }}
        run: |
          LABEL_FILE=$(mktemp)
          trap 'rm -f "$LABEL_FILE"' EXIT
          printf '%s' "$LABEL_NAME" > "$LABEL_FILE"
          if grep -qx 'swarm-ready' "$LABEL_FILE"; then
            gh issue comment "$ISSUE_NUMBER" --body "Issue queued for swarm triage."
          fi
```

---

## Registered MCP Tools

| MCP Tool | Purpose |
|---|---|
| `mcp__claude-flow__github_issue_track` | List, create, update, assign, or close GitHub issues |
| `mcp__claude-flow__github_pr_manage` | List, create, review, merge, or close pull requests |
| `mcp__claude-flow__github_repo_analyze` | Analyze repository structure and activity |
| `mcp__claude-flow__github_metrics` | Retrieve commit, contributor, and release metrics |
| `mcp__claude-flow__swarm_init` / `mcp__claude-flow__swarm_status` | Coordinate and monitor multi-agent execution |
| `mcp__claude-flow__task_create` / `mcp__claude-flow__task_list` | Track subtasks across agents |
| `mcp__claude-flow__memory_store` / `mcp__claude-flow__memory_search` | Store board IDs and sprint notes |

---

## Quick Reference
```bash
# Issue & PR queries
gh issue list --state open --limit 20
gh issue view 456 --json title,body,labels,comments
gh pr list --state open --limit 20

# Project board queries
gh project list --owner @me --format json
gh project item-list 1 --owner @me --format json

# Ruflo coordination
npx ruflo swarm status
npx ruflo task list
npx ruflo hooks pre-task --description "Sprint triage"
npx ruflo hooks post-task --task-id "sprint-triage"
```
