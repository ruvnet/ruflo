# verify check

Score an agent claim against verifier evidence and enforce the truth threshold.

## Usage

```bash
claude-flow verify check [options]
```

## Options

- `--agent <id>` (or the first positional argument) — agent making the claim
- `--task <id>` — optional task identifier
- `--evidence <json>` — verifier output: `test_results {passed,total}`,
  `lint_results {errors}`, `type_results {errors}`, `build_results {success}`
- `--evidence-file <path>` — read the evidence JSON from a file
- `--claim <json>` / `--reality <json>` — score claim accuracy instead of evidence
- `--threshold <0-1>` — override the configured threshold (default `0.95`)
- `--store` — persist the score for reports and reliability
- `--json` — machine-readable output

## Examples

```bash
# Green evidence: pass
claude-flow verify check --agent coder-1 \
  --evidence '{"test_results":{"passed":100,"total":100},"lint_results":{"errors":0},"type_results":{"errors":0},"build_results":{"success":true}}'

# The issue example: a claim that most tests pass is rejected
claude-flow verify check --agent coder-1 \
  --evidence '{"test_results":{"passed":11,"total":100}}'

# Catch a false "tests pass" claim
claude-flow verify check --agent coder-1 \
  --claim '{"tests_pass":true}' --reality '{"tests_pass":false}'
```

## Exit codes

- `0` — verification passed
- `1` — verification failed or no evidence was supplied