# Intelligence SOTA Report — 2026-12-12

TL;DR: Ruflo's MoE router (`v3/@claude-flow/neural/src/moe-router.ts`) persists
learned routing weights to `.swarm/moe-weights.json` with a plain
`writeFileSync`/`readFileSync` — no atomic rename, no fsync — the exact
failure class the 2026 ML-checkpoint ecosystem (Orbax, PyTorch Lightning)
and even LangGraph's own community have been actively hardening against
this year. Tonight's research also surfaced, but did not implement, a
stronger-scoring ReasoningBank retrieval-ranking candidate — rejected after
discovering its target class has zero live wiring into the shipped CLI
today (see Hypothesis section for the override rationale).

## What's New in 2026

| Finding | Source | Confidence |
|---|---|---|
| Atomic-rename-only checkpoint commit is insufficient without a directory `fsync` on ext4/XFS | arXiv:2511.18323 (Nov 2026, crash-consistent checkpointing) | A |
| DeepSeek's auxiliary-loss-free (bias-based) MoE load balancing outperforms gradient-competing aux-loss at scale | arXiv:2408.15664 + independent reproduction arXiv:2512.03915 | A |
| LangChain's own Postgres checkpoint saver can let a losing concurrent writer silently become the checkpoint tip (`ON CONFLICT DO NOTHING`) | LangChain community forum, Nov 2026 | B |
| Non-stationary LLM-routing bandits need geometric/decayed memory to recover quickly after a workload shift | arXiv:2604.00136 ParetoBandit (Mar 2026) | A |
| `HNSWIndex.getRandomLevel()` ignores its own computed `levelMult`, giving ~3x the intended graph levels at the production `M=16` default | direct code read (`v3/@claude-flow/memory/src/hnsw-index.ts`) | A |

## Ruflo Current Capability

`MoERouter.saveWeights()` (`moe-router.ts:739-793`) does a single
`writeFileSync(weightsPath, JSON.stringify(model, null, 2))` against the
live path; `loadWeights()` (`L684-733`) does a matching plain
`readFileSync`+`JSON.parse`. No temp file, no `renameSync`, no lock, no
integrity check. `saveWeights()` is only ever invoked today via the
fire-and-forget autosave inside `updateExpertWeights()` (`L613`,
`.catch(()=>{})`) — and `updateExpertWeights()` has **zero production
callers anywhere in `v3/`** (confirmed by repo-wide grep), so the write
path is currently latent, not actively exploited. The read path
(`loadWeights()` via `initialize()`) IS live: it runs once per process
through the router's singleton, which 3 real MCP tool handlers in
`hooks-tools.ts` (`hooks_intelligence`, `hooks_intelligence_stats`,
`hooks_intelligence_attention`'s `mode:'moe'` branch) touch today. On a
corrupt/partial read, `loadWeights()` already fails safe — it catches the
parse error, warns, and falls back to the fresh Xavier-initialized weights
already in memory, never throwing.

## Competitor Comparison

| Competitor / reference | What they do for concurrent-safe routing/model-state persistence | Grade |
|---|---|---|
| LangGraph (`SqliteSaver`/Postgres saver) | Docs scope `SqliteSaver` to "development only"; a Nov 2026 community thread reports the Postgres saver's `ON CONFLICT DO NOTHING` lets a losing concurrent writer silently become the checkpoint tip — the same lost-update class this finding targets, in a more mature persistence layer | B |
| Orbax (JAX checkpoint library) | Default commit is atomic rename (`AtomicRenameTemporaryPath`), with a documented fallback commit-marker for filesystems lacking atomic rename | A |
| PyTorch Lightning | Shipped PR #20011 moving checkpoint save onto a transactional path specifically so an interrupted save can't corrupt or replace a good checkpoint | A |
| arXiv:2511.18323 (Nov 2026) | Shows atomic rename alone is not sufficient on ext4/XFS without also `fsync`-ing the containing directory — refines the "just rename" convention most guides stop short of | A |
| LangGraph / AutoGen / CrewAI (routing itself) | None ship a trained/learned MoE-style gating network — routing is prompted or rule-based — so none of them have ever had to solve "concurrent-safe persistence of learned routing weights" at all; this is a structural reason for the gap, not a solved-but-unpublished one | A (verified directly against each project's docs — no learned gate exists to cite) |

## Hypothesis

**Selected candidate — override disclosed.** Tonight's Deep Researcher role
scored a different candidate higher (4.75 vs. 4.65): confidence/quality-
weighted MMR ranking in `ReasoningBank.retrieve()`
(`v3/@claude-flow/neural/src/reasoning-bank.ts`), justified partly on that
class being "the subsystem the audit itself certified as genuinely real."
Before implementing, STEP 6 grounding found that justification doesn't
hold today: a repo-wide trace (`NeuralLearningSystem`, `neural-package-
bridge.ts`, `hooks-tools.ts`, `neural-tools.ts`, `swarm/queen-
coordinator.ts`) found **zero live callers** of `@claude-flow/neural`'s
concrete `ReasoningBank` class anywhere in the shipped CLI — every
"reasoningBank" actually wired into a live MCP/hooks path resolves to one
of two *different* implementations (the external `agentic-flow/
reasoningbank` package, or `cli/src/memory/intelligence.ts`'s separate
`LocalReasoningBank`). That candidate is downgraded to a flagged future
lead (see Recommended Next Steps) rather than implemented on a stale
production-value assumption. The MoE persistence candidate, by contrast,
has a confirmed partially-live reachability story (read path live via 3
MCP handlers) and the deepest, most implementation-ready grounding of any
candidate tonight (exact code, exact fix pattern, two in-repo precedents).

Frozen hypothesis: Given concurrent writers calling `MoERouter.
saveWeights()` against the same `.swarm/moe-weights.json` path (simulating
the multiple same-cwd `ruflo mcp start` processes this repo's own CLAUDE.md
documents as a real, observed pattern), when `saveWeights()`/`loadWeights()`
are changed from a direct `writeFileSync`/`readFileSync` to a write-temp-
then-rename pattern, then `loadWeights()` should never observe a torn or
partially-written file and should always recover either the prior-good
weights or the latest fully-written weights, relative to the current
direct-write baseline (which can expose a reader to a partial file mid-
write), subject to: (quality invariant) single-writer save/load round-trip
behavior stays byte-identical to today (same `PersistedModel` schema,
version check, Xavier-init fallback on genuine corruption); (safety
invariant) a crash mid-save must leave the prior-good weights file intact,
never zero-length or truncated; (regression threshold) the full
`@claude-flow/neural` suite and `tsc --noEmit` show zero new failures
beyond intentionally-added tests, and the existing `moe-router-load-
balance.test.ts` save/load tests pass unchanged.

## Benchmarks

3 discriminating tests added to `moe-router-load-balance.test.ts`'s
existing `save/load persistence` block across two commits: (1) a save
mocked to fail mid-write (half the bytes emitted, then thrown) must
leave the live weights file byte-identical to the last successful save,
never a torn fragment, and must leave no stray temp file behind; (2) a
control confirming a failed save still reports `false`; (3) post-critique
— a directory-fsync failure *after* a successful rename must still
report `true` (no false negative on an already-successful save). No
synthetic benchmark corpus was needed — this is a binary correctness
property, not a tunable metric.

## Evaluation

Stash-isolated baseline (first commit, pre-fix): 12/13 pass, 1 fails
exactly as predicted — the torn-file content assertion. Candidate (first
commit): 13/13 pass; full `@claude-flow/neural` suite 187/187, 0
regressions; `tsc --noEmit` clean both ways. A fresh-context independent
adversarial critique (own stash/pop reproduction, own reachability grep
for `updateExpertWeights(`, own read of every changed line) returned
CONFIRMED-WITH-CAVEATS and found one real, fixable issue: the
directory-fsync false-negative described above. Fixed forward in a
second commit; that fix's test also surfaced an unrelated bug (`node:fs`
aliases the same `vi.mock('fs', ...)` module as `fs` here, so a "real
function" taken from `node:fs` inside a mock implementation recursively
re-enters the mock) and fixed it too. Re-verified: stash-isolated against
the first commit 13/13 pass / 1 fails as predicted; candidate 14/14; full
suite 188/188; `tsc --noEmit` clean both ways. No other script exercises
`moe-router.ts` outside the package's own vitest suite (2026-12-06 ledger
lesson, checked). Reward-hack scan (`mcp-scan.mjs --fail-on high`): 2
medium/1 low, 0 high, unrelated (stale repo-config findings, byte-
identical before and after both commits).

Two non-blocking caveats remain disclosed, not fixed tonight — both
matter only once `updateExpertWeights()` (the sole caller of
`saveWeights()`, and itself uncalled anywhere in `v3/` today) gets a real
production caller: (1) the directory fsync's behavior on Windows is
unverified — this package's CI only runs `ubuntu-latest`; (2) the new
mid-write test proves "no torn live file" against a thrown JS exception,
not literal OS-level crash/power-loss durability, which is what the
cited arXiv:2511.18323 paper's fsync-ordering finding is actually about
and which a unit test cannot exercise.

## Darwin Results

Skipped. This is a binary correctness fix (atomic write vs. non-atomic
write) with no tunable parameter to sweep — same precedent as every
binary-guard fix from 11-14 through 12-11.

## SOTA Proof & Witness

Evaluated: accepted (post-critique). Evaluator: real `vitest run` inside
`v3/@claude-flow/neural`, independently reproduced by a fresh-context
adversarial critic via its own stash/pop cycle. Verdict:
CONFIRMED-WITH-CAVEATS, one caveat fixed forward (false-negative on
directory-fsync failure), two caveats disclosed not fixed (Windows
behavior unverified; test proves no-torn-file, not crash/power-loss
durability). Reward-hack scan clean (0 high, byte-identical pre/post).
Darwin skipped (binary guard, no tunable parameter). Session commit,
report SHA256, and witness stamp below, computed per this routine's
standard procedure (SHA256 of this file, concatenated with the session's
starting commit, hashed again).

Session commit: c509778f9c44eae601d848232682de4aa850a4b1
Branch: dream/2026-12-12-intelligence
Commits: 1296a99 (candidate), f434e01 (post-critique forward-fix)
Evaluation receipt: `v3/@claude-flow/neural/__tests__/moe-router-load-balance.test.ts` (14 tests, 3 new discriminating/control across the fix + forward-fix)
Flywheel evidence: no local `.claude-flow/flywheel/` store in this checkout; evidence retained via this gist, the issue, and the PR instead
Darwin lineage: none (skipped — binary correctness fix, no tunable parameter)
Report SHA256: 92407070dd3357f1b03fb0205b89d5b8b4ef8116e59dcc947dc61867647840ca
Witness stamp: 80b214e94657c9a18236c4a209c7b4a3f4588ac4f1669ae107dda4ce21571572

Verifier procedure: fetch this gist raw, compute SHA256, concatenate with
the session commit above, compute SHA256 again; the result must equal
the witness stamp above.

## Recommended Next Steps

1. Add a version/update-count last-writer-wins check to `MoERouter`'s
   `PersistedModel` (it already carries a `version` field) so two
   concurrent writers don't silently overwrite each other with no trace —
   mirroring the exact bug LangChain's own community flagged for their
   Postgres checkpoint saver in Nov 2026.
2. Revisit `ReasoningBank.retrieve()`'s confidence/quality-weighted MMR
   ranking (`v3/@claude-flow/neural/src/reasoning-bank.ts`) on a future
   night — the mechanism and research grounding are both strong, but first
   either wire the class into a real MCP/hooks call path, or re-score it
   honestly against its current near-zero production reachability before
   picking it up again.
3. Fix `HNSWIndex.getRandomLevel()` (`v3/@claude-flow/memory/src/hnsw-
   index.ts:871-877`) to use the already-computed but dead `levelMult`
   field instead of a fixed p=0.5 geometric decay — a 3-line fix that
   brings the production `M=16` default back in line with the documented
   Malkov & Yashunin HNSW level-assignment formula (currently ~3x more
   levels than intended).
