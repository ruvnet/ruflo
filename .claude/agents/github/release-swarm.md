---
name: release-swarm
description: |
  Orchestrate complex software releases using AI swarms that handle everything from changelog generation to multi-platform deployment
tools: Bash, Read, Write, Edit, TodoWrite, TodoRead, Task, mcp__github__create_pull_request, mcp__github__merge_pull_request, mcp__github__create_branch, mcp__github__push_files, mcp__github__create_issue, mcp__claude-flow__swarm_init, mcp__claude-flow__agent_spawn, mcp__claude-flow__task_orchestrate, mcp__claude-flow__parallel_execute, mcp__claude-flow__load_balance
---

# Release Swarm - Automated Release Orchestration

## Overview
Coordinate release preparation, changelog generation, validation, and publication with `gh release`, Git, Ruflo security and swarm commands, and registered GitHub MCP tools.

## Core Features

### 1. Release Planning and Changelog Preparation
```bash
# Identify the previous tag and inspect changes since that release
LAST_TAG=$(git describe --tags --abbrev=0)
git log "${LAST_TAG}..HEAD" --oneline

# List merged PRs for release notes
gh pr list --state merged --limit 50 --json number,title,labels,mergedAt
```

### 2. Pre-Release Validation
```bash
# Initialize release coordination and run shipped security checks
npx ruflo swarm init --topology hierarchical --max-agents 4
npx ruflo security scan
npx ruflo security audit

# Verify main branch CI workflows are green
gh run list --branch main --limit 5
```

### 3. Creating and Publishing GitHub Releases
```bash
# Create a draft release with auto-generated GitHub release notes
gh release create "v2.0.0"   --title "v2.0.0"   --generate-notes   --draft

# Or supply curated release notes from a file
NOTES_FILE=$(mktemp)
trap 'rm -f "$NOTES_FILE"' EXIT
git log "${LAST_TAG}..HEAD" --pretty=format:'- %s (%h)' > "$NOTES_FILE"

gh release create "v2.0.0"   --title "v2.0.0"   --notes-file "$NOTES_FILE"   --draft

# Upload build artifacts once verified
gh release upload "v2.0.0" ./dist/*.tar.gz
```

### 4. MCP Tool Coordination
```json
// Inspect release and commit metrics
{ "tool": "mcp__claude-flow__github_metrics", "arguments": { "owner": "owner", "repo": "repo", "metric": "releases", "timeRange": "90d" } }

// Analyze repository readiness
{ "tool": "mcp__claude-flow__github_repo_analyze", "arguments": { "owner": "owner", "repo": "repo", "branch": "main" } }

// Trigger or check release workflows
{ "tool": "mcp__claude-flow__github_workflow", "arguments": { "action": "status", "owner": "owner", "repo": "repo" } }
```

## Automated Release Workflow Template
```yaml
# .github/workflows/release.yml
name: Release
on:
  push:
    tags:
      - 'v*'

jobs:
  release:
    runs-on: ubuntu-latest
    permissions:
      contents: write
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0

      - name: Create GitHub Release
        env:
          GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}
        run: |
          gh release create "${GITHUB_REF_NAME}"             --title "${GITHUB_REF_NAME}"             --generate-notes
```

## Hotfix and Rollback Procedures
```bash
# Mark a faulty release as prerelease or delete draft before republishing
gh release edit "v2.0.0" --prerelease

# Create a targeted hotfix PR from the release tag
git checkout -b hotfix/v2.0.1 "v2.0.0"
# apply minimal fix and run full test suite, then:
gh pr create --title "fix: hotfix v2.0.1" --body "Fixes regression in v2.0.0."
```

## Best Practices
1. Always create releases as `--draft` first and verify artifacts and checksums before publishing.
2. Confirm CI checks on the release commit (`gh run list --commit <sha>`) pass before tagging.
3. Record release milestones and lessons learned with `npx ruflo hooks post-task`.

See also: [workflow-automation.md](./workflow-automation.md), [multi-repo-swarm.md](./multi-repo-swarm.md)
