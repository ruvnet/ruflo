---
name: github-workflow-automation
version: 1.0.0
category: github
description: Advanced GitHub Actions workflow automation with AI swarm coordination, intelligent CI/CD pipelines, and comprehensive repository management
tags:
  - github
  - github-actions
  - ci-cd
  - workflow-automation
  - swarm-coordination
  - deployment
  - security
authors:
  - claude-flow
requires:
  - gh (GitHub CLI)
  - git
  - claude-flow@alpha
  - node (v16+)
priority: high
progressive_disclosure: true
---

# GitHub Workflow Automation Skill

> **CI/CD Pipeline Automation**: Inspect, validate, trigger, and troubleshoot GitHub Actions workflows using the GitHub CLI (`gh`), shipped Ruflo workflow and security commands, and registered MCP tools.

## Quick Start

### Inspect Workflows and Recent Runs
```bash
# List GitHub Actions workflows and recent runs
gh workflow list
gh run list --limit 10

# Inspect a failed run's logs
gh run view 123456789 --log-failed

# Re-run failed jobs after fixing a transient issue
gh run rerun 123456789 --failed
```

### Validate Local Ruflo Workflows and Security Gates
```bash
# Record task start and validate local Ruflo workflows
npx ruflo hooks pre-task --description "Audit and optimize CI workflows"
npx ruflo workflow list
npx ruflo workflow validate
npx ruflo workflow status

# Run shipped security scanners locally
npx ruflo security scan
npx ruflo security audit
npx ruflo security secrets
```

---

## Core Workflows

### 1. Triggering and Monitoring Pipelines
```bash
# Trigger a workflow_dispatch run on a target ref
gh workflow run ci.yml --ref main

# Watch progress until completion
gh run watch

# Check PR check-suite status
gh pr checks 123
```

### 2. Failure Triage and Automated Issue Filing
```bash
# Capture failure summary into a temporary file before opening an issue
BODY_FILE=$(mktemp)
trap 'rm -f "$BODY_FILE"' EXIT
gh run view "$RUN_ID" --json name,conclusion,url   --jq '"Workflow \(.name) finished with \(.conclusion): \(.url)"' > "$BODY_FILE"

gh issue create   --title "CI Failure: Run ${RUN_ID}"   --body-file "$BODY_FILE"   --label "ci-failure"
```

### 3. Hardened GitHub Actions Workflow Template
```yaml
# .github/workflows/ci-checks.yml
name: CI Checks
on:
  push:
    branches: [main]
  pull_request:

permissions:
  contents: read

jobs:
  validate:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4

      - name: Validate Workflows and Security
        run: |
          npx ruflo workflow validate
          npx ruflo security scan
```

---

## Registered MCP Tools

| MCP Tool | Purpose |
|---|---|
| `mcp__claude-flow__github_workflow` | List, trigger, check status, or cancel GitHub Actions workflows |
| `mcp__claude-flow__github_metrics` | Inspect repository activity and release metrics |
| `mcp__claude-flow__github_repo_analyze` | Analyze repository layout and CI surface |
| `mcp__claude-flow__workflow_create` | Create a Ruflo workflow definition |
| `mcp__claude-flow__workflow_validate` | Validate a Ruflo workflow definition |
| `mcp__claude-flow__workflow_execute` | Execute a Ruflo workflow |
| `mcp__claude-flow__workflow_status` | Check Ruflo workflow execution status |

---

## Best Practices
1. Set explicit minimal `permissions:` on every workflow job and pin actions (`actions/checkout@v4` or commit SHA).
2. Pass GitHub event fields through `env:` variables and `--body-file` rather than raw `${{ ... }}` interpolation in shell scripts.
3. Run `npx ruflo workflow validate` and `npx ruflo security scan` locally before pushing workflow changes.
