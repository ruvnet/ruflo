# 🔍 Verification Commands

Verify an installed ruflo artifact against its signed witness manifest, or
verify an agent claim against observable evidence.

## Overview

`ruflo verify` has two jobs:

1. **Witness verification** (the default action) — fetch or load the signed
   `verification.md.json` manifest, recompute the SHA-256 of every cited file in
   the installed artifact, and check the Ed25519 signature. This proves the
   installed fix footprint matches what was signed.
2. **Truth verification** (`init`, `check`, `report`) — enforce evidence-backed
   truth scores for agent claims. A self-reported success with no evidence never
   passes.

## Subcommands

### `verify init`

Create the verification policy and score store.

```bash
claude-flow verify init --mode strict --threshold 0.95
claude-flow verify init --mode passive --threshold 0.9 --rollback
```

Writes `.claude/config/verification.json` and creates
`.claude-flow/memory/truth-scores/`. Modes: `off`, `passive`, `active`, `strict`,
`pair`.

### `verify check`

Score an agent claim against verifier output and enforce the threshold. Exits
`1` when the score is below the threshold.

```bash
claude-flow verify check --agent coder-1 \
  --evidence '{"test_results":{"passed":95,"total":100},"lint_results":{"errors":0},"type_results":{"errors":0},"build_results":{"success":true}}'

claude-flow verify check --agent coder-1 --evidence-file evidence.json --json
claude-flow verify check --agent coder-1 \
  --claim '{"tests_pass":true}' --reality '{"tests_pass":false}'
```

### `verify report`

Aggregate persisted truth scores.

```bash
claude-flow verify report --format json
claude-flow verify report --period 7d --format markdown
```

## Witness verification

```bash
claude-flow verify
claude-flow verify --branch main
claude-flow verify --manifest ./verification.md.json
claude-flow verify --json
```

## Configuration

`.claude/config/verification.json` (created by `verify init`):

```json
{
  "enabled": true,
  "mode": "strict",
  "truth_threshold": 0.95,
  "weights": { "tests": 0.4, "lint": 0.2, "types": 0.2, "build": 0.2 },
  "rollback": { "enabled": false, "auto_rollback": false },
  "test_requirements": { "unit": true, "integration": true, "e2e": false }
}
```

## Related commands

- `truth` — score, history, reliability and reports
- `pair` — pair programming with independent verification