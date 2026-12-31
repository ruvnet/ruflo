---
name: github-code-review
version: 1.0.0
description: Comprehensive GitHub code review with AI-powered swarm coordination
category: github
tags: [code-review, github, swarm, pr-management, automation]
author: Claude Code Flow
requires:
  - github-cli
  - ruv-swarm
  - claude-flow
capabilities:
  - Multi-agent code review
  - Automated PR management
  - Security and performance analysis
  - Swarm-based review orchestration
  - Intelligent comment generation
  - Quality gate enforcement
---

# GitHub Code Review Skill

> **AI-Powered Code Review**: Coordinate multi-agent pull request reviews across security, performance, architecture, and maintainability using the GitHub CLI (`gh`), shipped Ruflo CLI commands, and registered MCP tools.

## Quick Start

### Inspect PR Context and Start Review
```bash
# Fetch PR metadata and diff with gh CLI
PR_DATA=$(gh pr view 123 --json files,additions,deletions,title,body)
PR_DIFF=$(gh pr diff 123)

# Record review task start via Ruflo hooks and initialize a review swarm
npx ruflo hooks pre-task --description "Multi-agent review for PR #123"
npx ruflo swarm init --topology mesh --max-agents 4

# Post initial review status
gh pr comment 123 --body "Multi-agent code review initiated."
```

### Run Automated Checks and Post Findings
```bash
# Run shipped security scanners locally on the checked-out PR branch
npx ruflo security scan
npx ruflo security secrets

# Check GitHub CI status
gh pr checks 123

# Submit review comments safely via --body-file
BODY_FILE=$(mktemp)
trap 'rm -f "$BODY_FILE"' EXIT
cat <<'EOF' > "$BODY_FILE"
### Multi-Agent Code Review Summary
- **Security**: verified with `ruflo security scan` and secret scanning
- **Correctness**: diff and regression tests reviewed
- **Checks**: CI status verified with `gh pr checks`
EOF

gh pr review 123 --comment --body-file "$BODY_FILE"
npx ruflo hooks post-task --task-id "pr-123-review"
```

---

## Core Review Dimensions

### 1. Security Review
Focus on injection vectors, authentication/authorization checks, secret exposure, and untrusted input handling:

```bash
CHANGED_FILES=$(gh pr view 123 --json files --jq '.files[].path')
npx ruflo security scan
npx ruflo security audit
npx ruflo security secrets
```

### 2. Performance & Architecture Review
Inspect changed files, diff size, hot paths, and module boundaries:

```bash
gh pr view 123 --json files,additions,deletions   --jq '.files[] | "\(.path): +\(.additions)/-\(.deletions)"'
npx ruflo memory store --namespace code-review --key "pr-123-notes" --value "Reviewed changed modules"
```

### 3. PR Review Decisions
Use `gh pr review` with `--body-file` so untrusted strings never expand in the shell:

```bash
BODY_FILE=$(mktemp)
trap 'rm -f "$BODY_FILE"' EXIT
printf 'Please address the failing check and add a regression test.
' > "$BODY_FILE"

# Comment, request changes, or approve
gh pr review 123 --request-changes --body-file "$BODY_FILE"
gh pr edit 123 --add-label "changes-requested"
```

---

## Registered MCP Tools

When running with the Ruflo MCP server enabled, coordinate reviews using these registered tools:

| MCP Tool | Purpose |
|---|---|
| `mcp__claude-flow__github_pr_manage` | List, create, review, merge, or close pull requests |
| `mcp__claude-flow__github_repo_analyze` | Analyze repository structure and context |
| `mcp__claude-flow__github_metrics` | Inspect commit, contributor, and release metrics |
| `mcp__claude-flow__swarm_init` | Initialize a multi-agent review swarm |
| `mcp__claude-flow__agent_spawn` | Spawn specialized reviewer agents |
| `mcp__claude-flow__task_create` | Track per-dimension review tasks |
| `mcp__claude-flow__swarm_status` | Check active review swarm health |
| `mcp__claude-flow__memory_store` / `mcp__claude-flow__memory_search` | Persist and recall recurring review patterns |

---

## CI/CD Integration

```yaml
# .github/workflows/pr-review.yml
name: PR Review Checks
on:
  pull_request:
    types: [opened, synchronize, ready_for_review]

jobs:
  review-checks:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      pull-requests: read
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0

      - name: Inspect PR Files
        env:
          GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}
          PR_NUMBER: ${{ github.event.pull_request.number }}
        run: gh pr view "$PR_NUMBER" --json title,files,additions,deletions
```

## Best Practices
1. Keep review comments concrete, referencing exact files, symbols, and reproducible edge cases.
2. Always pass PR titles, bodies, and comments through `--body-file` or `env:` variables.
3. Combine automated checks (`ruflo security scan`, project test suite, linters) with human architectural judgment.
