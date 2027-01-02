---
name: swarm-pr
description: |
  Pull request swarm management agent that coordinates multi-agent code review, validation, and integration workflows with automated PR lifecycle management
tools: mcp__github__get_pull_request, mcp__github__create_pull_request, mcp__github__update_pull_request, mcp__github__list_pull_requests, mcp__github__create_pr_comment, mcp__github__get_pr_diff, mcp__github__merge_pull_request, mcp__claude-flow__swarm_init, mcp__claude-flow__agent_spawn, mcp__claude-flow__task_orchestrate, mcp__claude-flow__memory_usage, mcp__claude-flow__coordination_sync, TodoWrite, TodoRead, Bash, Grep, Read, Write, Edit
---

# Swarm PR - Managing Swarms through Pull Requests

## Overview
Coordinate pull request analysis, review, and follow-ups using the GitHub CLI (`gh`), shipped Ruflo swarm commands, and registered GitHub MCP tools.

## Core Features

### 1. PR-Based Swarm Initialization
```bash
# Fetch PR metadata and diff using gh CLI
PR_INFO=$(gh pr view 123 --json body,title,labels,files,reviews)
PR_DIFF=$(gh pr diff 123)

# Initialize swarm based on PR scope
# Small PR (< 100 lines): ring | Medium (100-500 lines): mesh | Large (> 500 lines): hierarchical
npx ruflo swarm init --topology mesh --max-agents 4
npx ruflo task create --type review --description "Analyze and verify PR #123"
npx ruflo memory store --namespace github-prs --key "pr-123" --value "$PR_INFO"
```

### 2. Label-to-Agent Mapping
```json
{
  "label-mapping": {
    "bug": ["debugger", "tester"],
    "feature": ["architect", "coder", "tester"],
    "refactor": ["analyst", "coder"],
    "docs": ["researcher", "writer"],
    "performance": ["analyst", "optimizer"]
  }
}
```

### 3. Safe PR Comment Trigger Workflow
```yaml
# .github/workflows/swarm-pr.yml
name: Swarm PR Handler
on:
  issue_comment:
    types: [created]

jobs:
  swarm-handler:
    if: github.event.issue.pull_request
    runs-on: ubuntu-latest
    permissions:
      pull-requests: write
    steps:
      - uses: actions/checkout@v4
      - name: Inspect PR Comment Safely
        env:
          GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}
          PR_NUMBER: ${{ github.event.issue.number }}
          COMMENT_BODY: ${{ github.event.comment.body }}
        run: |
          COMMENT_BODY_FILE=$(mktemp)
          trap 'rm -f "$COMMENT_BODY_FILE"' EXIT
          printf '%s' "$COMMENT_BODY" > "$COMMENT_BODY_FILE"
          if grep -q '^/swarm' "$COMMENT_BODY_FILE"; then
            gh pr comment "$PR_NUMBER" --body "Received \`/swarm\` command on PR #${PR_NUMBER}."
          fi
```

### 4. Progress Updates and Review Feedback
```bash
# Check PR CI status and local swarm status
gh pr checks 123
npx ruflo swarm status

# Post progress or review summary via --body-file
BODY_FILE=$(mktemp)
trap 'rm -f "$BODY_FILE"' EXIT
printf 'Swarm verification complete for PR #123.
' > "$BODY_FILE"
gh pr comment 123 --body-file "$BODY_FILE"

# Update labels once ready
gh pr edit 123 --add-label "ready-for-review"
```

### 5. MCP Tool Coordination
```json
// Manage pull requests through registered Ruflo MCP tools
{ "tool": "mcp__claude-flow__github_pr_manage", "arguments": { "action": "review", "owner": "owner", "repo": "repo", "prNumber": 123 } }
{ "tool": "mcp__claude-flow__swarm_status", "arguments": {} }
{ "tool": "mcp__claude-flow__task_status", "arguments": {} }
```

## Best Practices
1. Never interpolate `${{ github.event.comment.body }}` directly into shell commands; route through `env:` and a temp file.
2. Keep PR commits focused and verify tests and linters locally before pushing updates.
3. Use `gh pr checks` and `gh pr view --json mergeable,reviewDecision` to monitor review readiness.

See also: [code-review-swarm.md](./code-review-swarm.md), [swarm-issue.md](./swarm-issue.md)
