# Intelligence SOTA Report — 2027-01-02

TL;DR: `MoERouter.getLoadBalance()`/`computeGiniCoefficient()` reported a
mathematically invalid load-balance health signal — `giniCoefficient≈1.125`
and `coefficientOfVariation≈1.0` for a *perfectly balanced* router, and
`giniCoefficient` could exceed 1 entirely (measured 2.875 for a fully-skewed
8-expert history) — at the shipped default `topK=2`. Root cause: three
derived metrics divided by `this.totalRoutings` (the real `route()` call
count) instead of `sum(this.routingCounts)` (the true total routing
*events*), and those two diverge by exactly `topK` whenever `topK>1`. Fixed
by computing the true sum once and using it consistently; `totalRoutings`
itself, correctly distinct elsewhere in this file since the 2026-12-04
persistence fix, is untouched. Zero existing test caught this —
`computeGiniCoefficient()` had no test coverage before tonight. Independently
re-derived and CONFIRMED by a fresh-context adversarial critic with its own
numeric example and its own stash/pop reproduction.

This was selected over a performance-shaped candidate (HNSW-routing the
sibling `ReasoningBank.detectContradictions()`'s O(n²) scan) specifically
*because* it is a correctness bug with a small, deterministic, easily
reviewable fix — STEP 1.1's bias given tonight's ledger check below.

## What's New in 2026

| Finding | Source | Confidence |
|---|---|---|
| Graphiti (Zep) runs a deterministic MinHash+LSH fast path before an LLM fallback for entity resolution/contradiction handling — the same "cheap approximate pass before exact comparison" shape as Ruflo's own HNSW-candidate-routing fixes elsewhere in this file's sibling class | codepointer.substack.com survey, cross-referenced against Zep's own docs structure | B |
| TOKI: a formal bitemporal operator algebra for contradiction resolution in LLM-agent persistent memory (arXiv:2606.06240) — a more principled alternative to Ruflo's current heuristic (cosine-sim>0.8 AND quality-diff>0.4 ⇒ mark lower-quality consolidated) | arXiv preprint, single source, not independently reproduced tonight | C |
| MemoryAgentBench's conflict-resolution split: *all* evaluated methods score ≤7% on multi-hop contradiction scenarios | dev.to summary of the benchmark | B |
| CrewAI is the one mainstream framework with built-in memory dedup, backed by LanceDB (ANN-indexed) at a 0.85 threshold — LangGraph/AutoGen ship no fact extraction or dedup at all | Mem0's comparative table (vendor source, cross-checked against a second independent comparison) | B |

**Why the competitor table below is mostly "None," explained (v3.1
requirement):** none of LangGraph/AutoGen/CrewAI ship a *load-balance health
metric* for a mixture-of-experts router at all — MoE routing with a
user-facing Gini/CV diagnostic is not a capability these orchestration
frameworks have any reason to build, since none of them route across a
learned expert gate the way Ruflo's MoE router does. This is a genuine
category gap, not a deliberately-avoided one: the closest real comparison
point is the ML-systems literature computeGiniCoefficient() is itself
implementing (standard discrete Gini, correctly bounded at `(n-1)/n` for
finite `n`, not 1 — confirmed both by hand and by the adversarial critic's
independent re-derivation).

## Ruflo Current Capability

`v3/@claude-flow/neural/src/moe-router.ts`'s `MoERouter` (`NUM_EXPERTS=8`,
default `topK=2`) is the real cost-optimal routing engine behind `hooks
route`/`neural predict` and is surfaced to operators via
`v3/@claude-flow/cli/src/mcp-tools/hooks-tools.ts:4148-4161`'s MCP status
tool, which reads `giniCoefficient`/`coefficientOfVariation`/`utilization`
directly off `getLoadBalance()` and rounds them for display — confirmed by
direct read of the handler, independently re-confirmed by tonight's critic.
Verified directly against current `main`: at `topK=2` (the shipped default),
`getLoadBalance()`'s three derived fields were silently off by a factor of
`topK` because `this.totalRoutings` (route() call count) was substituted for
`sum(this.routingCounts)` (true routing-event total) — identical only when
`topK===1`. No prior Dream Cycle night touched this function; 2026-12-27's
intelligence night disclosed-but-did-not-fix this exact finding ("scored
lower... new disclosed-not-fixed finding") while implementing a different
candidate (`biasBalancing` for the same file's `updateExpertWeights()`).

## Competitor Comparison

| Competitor | MoE-style load-balance health diagnostic | Grade |
|---|---|---|
| LangGraph | No learned expert-gate router exists in the framework | N/A — category gap |
| AutoGen | No learned expert-gate router exists in the framework | N/A — category gap |
| CrewAI | No learned expert-gate router exists in the framework | N/A — category gap |
| OpenAI Agents SDK | No learned expert-gate router exists in the framework | N/A — category gap |
| Ruflo `MoERouter` | Ships the diagnostic, but it was mathematically invalid at the shipped default before tonight | Fixed tonight (was broken since `topK` became configurable) |

## Hypothesis

> Given `MoERouter` operating at `NUM_EXPERTS=8` and its default `topK=2`,
> when `getLoadBalance()`/`computeGiniCoefficient()` are fixed to derive
> `utilization`, `giniCoefficient`, and `coefficientOfVariation` from
> `sum(this.routingCounts)` instead of `this.totalRoutings`, then a
> perfectly balanced routing history should report `giniCoefficient≈0` and
> `coefficientOfVariation≈0` (relative to today's baseline of ≈1.125/≈1.0),
> and `giniCoefficient` should never exceed its valid `(n-1)/n` ceiling for
> any history, subject to:
> - zero behavior change when `topK===1` (where the two totals already
>   coincide, so old and new formulas agree exactly — a control case);
> - `this.totalRoutings` itself, returned unchanged, must stay the real
>   `route()` call count, not be conflated with the routing-event sum;
> - zero regressions in the existing `@claude-flow/neural` test suite.

Frozen before evaluation; not modified after.

## Benchmarks

No timing/performance corpus applies — this is a correctness fix with no
tunable parameter, evaluated via deterministic unit tests, not a benchmark
suite. The discriminating fixtures inject exact `routingCounts`/
`totalRoutings` pairs through `MoERouter`'s own real `saveWeights()`/
`loadWeights()` file round-trip (reusing a legitimately-saved model's weight
matrices, hand-editing only the `stats` block) rather than via a private-API
backdoor, so the test exercises the real persistence path too.

## Evaluation

Stash-isolated baseline (`git stash push -- src/moe-router.ts`, new test file
kept at candidate state): 2/14 fail — both discriminating tests, at the
exact hand-predicted values (`1.124999999...` for the balanced case,
`2.874999999...` for the fully-skewed case; float32-array storage accounts
for the `1e-10`-scale residual). The topK=1 control and all 11 pre-existing
tests pass against baseline, confirming no vacuous pass and no unrelated
breakage. Candidate: 14/14 in this file; full `@claude-flow/neural` package
188/188 (185 pre-existing + 3 new), 0 regressions; `npx tsc --noEmit` clean
both ways. Checked for other production callers before claiming this is
the only affected path: `grep` across `v3/@claude-flow/cli/src` and
`v3/mcp` found exactly one consumer of the three affected fields
(`hooks-tools.ts`'s MCP status handler, display-only, no branching logic
depends on the specific sum).

**Independently reproduced by a fresh-context adversarial critic** (separate
subagent, own stash/pop cycle, own hand-derivation using a *different*
concrete `routingCounts` example than either test fixture): confirmed the
bug and fix with a third independent numeric example
(`[1,2,3,4,5,6,7,8]`, `totalRoutings=18` ⇒ buggy `gini=1.7083`, fixed
`gini=0.2917`), confirmed baseline fails the same 2 tests at the same
values, confirmed 188/188 + clean `tsc` with the fix restored, confirmed no
pre-existing test assertion was altered and no fixture/benchmark file was
touched, confirmed the added `Math.min(1, gini)` clamp is inert under valid
input (mathematically unreachable >1 once the sum is correct) and is a
defensive-only addition. **Verdict: CONFIRMED**, no caveats raised.

## Darwin Results

Skipped — this is a binary correctness fix with no tunable parameter in
scope (same precedent as every structural/table-entry fix since
2026-11-14: nothing here is a knob to bound-evolve).

## SOTA Proof & Witness

Evaluated: accepted. No local `.claude-flow/flywheel/` store in this
checkout (confirmed absent again tonight); evidence retained via this gist,
the issue, the PR, and `git log -p` on the two changed files as the
reproducible receipt.

Witness stamp (SHA256 of this file's content up to this line, concatenated
with the session commit, re-hashed — see Verifier below):

```
Report SHA256 (pre-witness-section content): a8e6591a6b584072546fe3ef23828753eb2ac0d2629feb7ac9e407aa85197509
Session commit: 0bf8b025b38b595ab13916d4b24024c31f2d4fa6
Witness: 4c1f96d2c9f79d7076d963db8e4f3db8e4bf57b37b75d10e69802f3a037e19a9
```

Verifier: reconstruct this gist with the witness values blanked, `sha256sum`
it, concatenate with the session commit above, `sha256sum` again — result
must equal the witness.

## Recommended Next Steps

1. Review and triage the dream-cycle draft-PR backlog: as of tonight, gh
   api confirms every dream-cycle PR from 2026-12-12 through 2027-01-01
   (#5373 through #5638, ~20 PRs) is still `open`/`merged:false`, and the
   oldest (#5373, 21 days old) has **zero** comments/reviews — the
   zero-merge streak is now the dominant risk to this pipeline's value,
   bigger than any single night's finding. Tonight deliberately picked the
   smallest, most reviewable candidate available in response (STEP 1.1);
   that only helps once review capacity also catches up.
2. Before merging the still-open `v3/@claude-flow/neural/src/reasoning-bank.ts`
   HNSW-candidate-routing PR (#5402/#5404, `deduplicateMemories()`), run a
   real wall-clock benchmark on it — it was ACCEPTed on correctness tests
   alone, but 2026-12-25 measured the *identical* HNSW-per-call-query
   pattern applied to a sibling package's `consolidate()` and found it
   **slower at every tested N** (async/native-boundary overhead dominates).
   #5402/#5404's sibling-function fix for `detectContradictions()` was
   considered as tonight's candidate and set aside specifically because of
   this unresolved doubt — it deserves the same wall-clock rigor before
   anyone trusts its correctness-only ACCEPT.
3. Separately, verify 2026-12-15's ledger entry (#5402/#5404) claim that
   `deduplicateMemories()` is "confirmed live-reachable from a real
   background daemon running every 60 seconds (`hooks/src/daemons/index.ts`)"
   — tonight's own tracing shows `HooksLearningDaemon` imports `reasoningBank`
   from `hooks/src/reasoningbank/index.ts`, a *different* class with no
   `deduplicateMemories()`/`detectContradictions()` methods at all. The
   function this fix targets is real and reachable (via `hooks pretrain`'s
   MCP/CLI path on the persisted `.swarm/memory.db` singleton, confirmed
   tonight), but likely not via the specific 60-second daemon tick that PR
   claims — worth a correction before merge so reviewers aren't relying on
   a reachability claim that doesn't hold up.
