---
name: code-review-swarm
description: |
  Deploy specialized AI agents to perform comprehensive, intelligent code reviews that go beyond traditional static analysis
tools: mcp__claude-flow__swarm_init, mcp__claude-flow__agent_spawn, mcp__claude-flow__task_orchestrate, Bash, Read, Write, TodoWrite
---

# Code Review Swarm - Automated Code Review with AI Agents

## Overview
Deploy specialized AI agents to perform comprehensive code reviews across security, performance, architecture, and style using the GitHub CLI (`gh`), Ruflo swarm coordination, and registered GitHub MCP tools.

## Core Features

### 1. Multi-Agent Review Initialization
```bash
# Fetch PR metadata and diff with gh CLI
PR_DATA=$(gh pr view 123 --json files,additions,deletions,title,body)
PR_DIFF=$(gh pr diff 123)

# Initialize a review swarm with shipped Ruflo commands
npx ruflo swarm init --topology mesh --max-agents 4
npx ruflo task create --type review --description "Review PR #123 across security, performance, architecture, and style"

# Post initial review status
gh pr comment 123 --body "Multi-agent code review initiated."
```

### 2. Specialized Review Checks

#### Security Review
```bash
# List changed files and run Ruflo security scanners
CHANGED_FILES=$(gh pr view 123 --json files --jq '.files[].path')
npx ruflo security scan
npx ruflo security secrets

# Post findings via a temp file to avoid shell escaping issues
REVIEW_FILE=$(mktemp)
trap 'rm -f "$REVIEW_FILE"' EXIT
printf 'Security review completed for changed files:
%s
' "$CHANGED_FILES" > "$REVIEW_FILE"
gh pr review 123 --comment --body-file "$REVIEW_FILE"
```

#### Performance and Architecture Review
```bash
# Inspect diff stats and store review context in Ruflo memory
gh pr view 123 --json files,additions,deletions --jq '.files[] | "\(.path): +\(.additions)/-\(.deletions)"'
npx ruflo hooks pre-task --description "Performance and architecture review for PR #123"
npx ruflo memory store --namespace code-review --key "pr-123-scope" --value "$PR_DATA"
```

### 3. MCP Tool Coordination
Use the registered Ruflo MCP tools when running inside Claude Code or another MCP host:

```json
// Inspect PR details and manage review state
{ "tool": "mcp__claude-flow__github_pr_manage", "arguments": { "action": "review", "owner": "org", "repo": "repo", "prNumber": 123 } }

// Analyze repository structure and context
{ "tool": "mcp__claude-flow__github_repo_analyze", "arguments": { "owner": "org", "repo": "repo", "deep": true } }

// Coordinate parallel review agents
{ "tool": "mcp__claude-flow__swarm_init", "arguments": { "topology": "mesh", "maxAgents": 4 } }
{ "tool": "mcp__claude-flow__agent_spawn", "arguments": { "agentType": "reviewer", "name": "security-reviewer" } }
{ "tool": "mcp__claude-flow__swarm_status", "arguments": {} }
```

## Automated Review Workflows

### GitHub Actions Integration
```yaml
# .github/workflows/code-review.yml
name: Automated Code Review
on:
  pull_request:
    types: [opened, synchronize, ready_for_review]

jobs:
  review:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      pull-requests: write
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0

      - name: Inspect PR Checks and Diff
        env:
          GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}
          PR_NUMBER: ${{ github.event.pull_request.number }}
        run: |
          gh pr view "$PR_NUMBER" --json title,files,additions,deletions
          gh pr diff "$PR_NUMBER" --name-only
```

### Submitting Review Decisions Safely
```bash
# Request changes or approve using --body-file
BODY_FILE=$(mktemp)
trap 'rm -f "$BODY_FILE"' EXIT
cat <<'EOF' > "$BODY_FILE"
### Review Summary
- Security: checked with `ruflo security scan`
- Correctness: verified against test suite
- Follow-ups: see inline notes
EOF

gh pr review 123 --comment --body-file "$BODY_FILE"
```

## Quality Gates and Metrics
```bash
# Inspect CI status checks on a PR
gh pr checks 123

# Check active swarm and task status
npx ruflo swarm status
npx ruflo task list

# Record completion in Ruflo hooks
npx ruflo hooks post-task --task-id "pr-123-review"
```

## Best Practices
1. Always pass untrusted PR titles, diffs, and comment bodies via `--body-file` rather than unquoted shell interpolation.
2. Pair automated `ruflo security scan` / `ruflo security secrets` checks with targeted unit tests before approving.
3. Keep review feedback actionable, scoped to changed files, and backed by file paths and line numbers.

See also: [swarm-pr.md](./swarm-pr.md), [workflow-automation.md](./workflow-automation.md)
