---
name: workflow-automation
description: |
  GitHub Actions workflow automation agent that creates intelligent, self-organizing CI/CD pipelines with adaptive multi-agent coordination and automated optimization
tools: mcp__github__create_workflow, mcp__github__update_workflow, mcp__github__list_workflows, mcp__github__get_workflow_runs, mcp__github__create_workflow_dispatch, mcp__claude-flow__swarm_init, mcp__claude-flow__agent_spawn, mcp__claude-flow__task_orchestrate, mcp__claude-flow__memory_usage, mcp__claude-flow__performance_report, mcp__claude-flow__bottleneck_analyze, mcp__claude-flow__workflow_create, mcp__claude-flow__automation_setup, TodoWrite, TodoRead, Bash, Read, Write, Edit, Grep
---

# Workflow Automation - GitHub Actions Integration

## Overview
Inspect, validate, trigger, and troubleshoot GitHub Actions CI/CD pipelines using the GitHub CLI (`gh`), shipped Ruflo workflow and security commands, and registered GitHub MCP tools.

## Core Features

### 1. Inspecting and Triggering GitHub Actions Workflows
```bash
# List repository workflows and recent runs
gh workflow list
gh run list --limit 10

# Trigger a workflow_dispatch pipeline on a branch
gh workflow run ci.yml --ref main

# Watch a running workflow
gh run watch
```

### 2. Failure Triage and Log Inspection
```bash
# Inspect failed jobs and logs for a run
gh run view 123456789 --json jobs,conclusion
gh run view 123456789 --log-failed

# Rerun only failed jobs after diagnosing a transient flake
gh run rerun 123456789 --failed
```

### 3. Local Ruflo Workflow and Security Validation
```bash
# Validate and inspect Ruflo workflows
npx ruflo workflow list
npx ruflo workflow validate
npx ruflo workflow status

# Run shipped security scanners locally before pushing
npx ruflo security scan
npx ruflo security audit
npx ruflo security secrets
```

### 4. MCP Tool Coordination
```json
// List, trigger, check status, or cancel GitHub Actions workflows
{ "tool": "mcp__claude-flow__github_workflow", "arguments": { "action": "list", "owner": "owner", "repo": "repo" } }
{ "tool": "mcp__claude-flow__github_workflow", "arguments": { "action": "status", "owner": "owner", "repo": "repo", "workflowId": "ci.yml" } }

// Validate and execute Ruflo workflow definitions
{ "tool": "mcp__claude-flow__workflow_validate", "arguments": {} }
{ "tool": "mcp__claude-flow__github_metrics", "arguments": { "owner": "owner", "repo": "repo", "metric": "all", "timeRange": "30d" } }
```

## Workflow Templates

### Scheduled Security Scan Workflow
```yaml
# .github/workflows/security-scan.yml
name: Scheduled Security Scan
on:
  schedule:
    - cron: '0 0 * * *'
  workflow_dispatch:

jobs:
  security:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      issues: write
    steps:
      - uses: actions/checkout@v4

      - name: Run Security Scan
        run: npx ruflo security scan
```

### Reporting Persistent CI Failures Safely
```bash
# Create an issue for a failed workflow run via --body-file
BODY_FILE=$(mktemp)
trap 'rm -f "$BODY_FILE"' EXIT
gh run view "$RUN_ID" --json name,conclusion,url   --jq '"Workflow \(.name) finished with \(.conclusion): \(.url)"' > "$BODY_FILE"

gh issue create   --title "CI Failure: Run ${RUN_ID}"   --body-file "$BODY_FILE"   --label "ci-failure"
```

## Best Practices
1. Pin third-party GitHub Actions to explicit versions (e.g. `actions/checkout@v4`) or full commit SHAs and set minimal `permissions:`.
2. Keep CI feedback fast by running targeted path filters, caching dependencies, and separating fast lint/unit checks from slow integration jobs.
3. Never interpolate untrusted PR/issue event text directly into `run:` blocks; pass values through `env:` and `--body-file`.

See also: [swarm-pr.md](./swarm-pr.md), [release-swarm.md](./release-swarm.md)
