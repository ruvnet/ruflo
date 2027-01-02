#!/usr/bin/env bash
# Structural and offline test smoke contract for ruflo-sandbox-chronovm (ADR-492).
set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PASS=0
FAIL=0
step() { printf "  %s ... " "$1"; }
ok()   { printf "PASS\n"; PASS=$((PASS+1)); }
bad()  { printf "FAIL: %s\n" "$1"; FAIL=$((FAIL+1)); }

run_node_tests() {
  local label="$1"
  local file="$2"
  step "$label"
  local out
  if out=$(node --test "$file" 2>&1); then
    ok
  else
    printf "\n%s\n" "$out"
    bad "node --test $file failed"
  fi
}

step "1. plugin.json is ruflo-sandbox-chronovm 0.1.0 with required keywords"
P="$ROOT/.claude-plugin/plugin.json"
v=$(grep -E '"version"' "$P" | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -1)
n=$(grep -E '"name"' "$P" | grep -oE 'ruflo-sandbox-chronovm' | head -1)
if [[ "$v" != "0.1.0" ]]; then bad "expected version 0.1.0, got '$v'";
elif [[ "$n" != "ruflo-sandbox-chronovm" ]]; then bad "expected name ruflo-sandbox-chronovm";
else
  miss=""
  for k in sandbox-backend chronovm adr-492 optional; do
    grep -q "\"$k\"" "$P" || miss="$miss $k"
  done
  [[ -z "$miss" ]] && ok || bad "missing keywords:$miss"
fi

step "2. sandbox-backend skill has valid frontmatter and explicit tools"
F="$ROOT/skills/sandbox-backend/SKILL.md"
miss=""
[[ -f "$F" ]] || miss="$miss missing-skill"
if [[ -f "$F" ]]; then
  grep -q '^name: sandbox-backend$' "$F" || miss="$miss name"
  grep -q '^description: .\+' "$F" || miss="$miss description"
  grep -q '^allowed-tools: .\+' "$F" || miss="$miss allowed-tools"
  grep -q '^allowed-tools:[[:space:]]*\*' "$F" && miss="$miss wildcard-allowed-tools"
fi
[[ -z "$miss" ]] && ok || bad "$miss"

step "3. ADR-492 defines all seven backend operations"
ADR="$ROOT/../../v3/docs/adr/ADR-492-pluggable-sandbox-execution-backend.md"
miss=""
[[ -f "$ADR" ]] || miss="$miss missing-adr"
if [[ -f "$ADR" ]]; then
  for m in create exec checkpoint fork sleep wake destroy; do
    grep -q "$m" "$ADR" || miss="$miss $m"
  done
fi
[[ -z "$miss" ]] && ok || bad "$miss"

run_node_tests "4. backend contract tests" "$ROOT/tests/backend.test.mjs"
run_node_tests "5. ChronoVM adapter tests" "$ROOT/tests/chronovm.test.mjs"

step "6. plugin text has no wildcard tools or legacy standalone MCP namespace"
if grep -rq 'mcp__claude-flow__' "$ROOT" --include='*.md' --include='*.mjs' --include='*.json' >/dev/null 2>&1; then # audit-allow: standalone-mcp-prefix - negative check only
  bad "legacy standalone MCP namespace reference found"
elif grep -rq '^allowed-tools:[[:space:]]*\*' "$ROOT/skills" --include='SKILL.md' >/dev/null 2>&1; then
  bad "wildcard allowed-tools found"
else
  ok
fi

printf "\n%s passed, %s failed\n" "$PASS" "$FAIL"
[[ $FAIL -eq 0 ]] || exit 1
