# 📊 Truth Command

Score agent claims against observable evidence and track reliability over time.

## Overview

`ruflo truth` is the CLI for the verification system. An agent's self-report is
never enough: `truth score` requires verifier output (tests, lint, types, build)
or an explicit claim/reality pair. With `--enforce`, a score below the configured
threshold makes the command exit non-zero, so a caller cannot continue on a false
success.

Scores are stored under `.claude-flow/memory/truth-scores/`. The verification
policy lives in `.claude/config/verification.json` (default threshold `0.95`).

## Usage

```bash
claude-flow truth [options]                 # same as `truth report`
claude-flow truth score [options]           # calculate or enforce a claim
claude-flow truth history --agent <id>      # stored scores for one agent
claude-flow truth reliability --agent <id>  # historical reliability + trend
claude-flow truth report [options]          # aggregate report
```

## Score options

- `--agent <id>` (or the first positional argument) — required
- `--task <id>` — optional task identifier
- `--evidence <json>` / `--evidence-file <path>` — verifier output:
  `test_results {passed,total}`, `lint_results {errors}`, `type_results {errors}`,
  `build_results {success}`
- `--claim <json>` / `--reality <json>` — score claim accuracy instead of evidence
- `--threshold <0-1>` — override the configured threshold
- `--enforce` — exit `1` when the score misses the threshold
- `--store` — persist the score for reports and reliability
- `--json` — machine-readable output

## Report options

- `--format <type>` — table (default), json, markdown, csv, html
- `--period <time>` — 1h, 24h, 7d or 30d
- `--agent <name>` — filter to one agent
- `--threshold <0-1>` — only show agents whose average is below this value
- `--export <file>` — write the report to a file
- `--json` — machine-readable output

## Examples

```bash
# Calculate a score from real verifier output
claude-flow truth score --agent coder-1 --task task-42 \
  --evidence '{"test_results":{"passed":95,"total":100},"lint_results":{"errors":0},"type_results":{"errors":0},"build_results":{"success":true}}'

# Enforce the threshold: exits 1 if the evidence does not support the claim
claude-flow truth score --agent coder-1 --evidence-file evidence.json --enforce

# Catch a false "tests pass" claim
claude-flow truth score --agent coder-1 \
  --claim '{"tests_pass":true}' --reality '{"tests_pass":false}'

# Persist, then report
claude-flow truth score --agent coder-1 --evidence-file evidence.json --store
claude-flow truth reliability --agent coder-1
claude-flow truth report --period 7d --format json
```

## Scoring

Evidence weights: tests `0.4`, lint `0.2`, types `0.2`, build `0.2` (a fully
green run is `1.0`). Missing evidence contributes `0`. Data and build claims are
binary; test results use `passed / total`.

| Score | Meaning |
|-------|---------|
| `1.0–0.95` | Acceptable at the default threshold |
| `0.94–0.85` | Below the default threshold; review required |
| `<0.85` | Critical |

## Verification policy

Initialize the policy and score store with:

```bash
claude-flow verify init --mode strict --threshold 0.95
```

This writes `.claude/config/verification.json` and creates
`.claude-flow/memory/truth-scores/`. `claude-flow verify check` is an alias for
`truth score --enforce`.

## CI integration

```yaml
- name: Enforce agent truth score
  run: npx ruflo verify check --agent "$AGENT_ID" --evidence-file evidence.json --json
```

## Related commands

- `verify` — witness-manifest verification plus `init`, `check` and `report`
- `pair` — pair programming session state