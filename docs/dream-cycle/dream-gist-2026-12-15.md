# Performance SOTA Report — 2026-12-15

TL;DR: In 2026, Ruflo's ReasoningBank — the memory-consolidation half of the
4-step intelligence pipeline (RETRIEVE → JUDGE → DISTILL → CONSOLIDATE) — ran
an O(n²) all-pairs cosine scan in `deduplicateMemories()` every single
CONSOLIDATE cycle, even though the exact same class already wires AgentDB's
HNSW index for RETRIEVE and every stored memory is already indexed in it.
Fixed to route candidate-pair generation through a top-K HNSW query per
entry, falling back to the original exhaustive algorithm whenever AgentDB is
unavailable. Scan surfaces (security, hive-mind) turned up two smaller,
independently well-scoped follow-ups, deferred rather than bundled into
tonight's one-conceptual-change diff.

## What's New in 2026

| Finding | Source | Confidence |
|---|---|---|
| Switch Transformer-style expert capacity/load-balancing aux loss is foundational, widely reproduced MoE theory Ruflo already implements correctly in one code path (`calculateExpertScores`) but not another (`moeCoordination`) | arXiv:2101.03961 (Fedus et al., JMLR) | A |
| HNSW deletion's standard mitigation is defer/tombstone, not immediate repair; Ruflo's `HNSWIndex.removePoint()` does neither | Curator, arXiv:2401.07119; Intel SVS docs | B |
| Qdrant 1.18 TurboQuant beats binary quantization recall by 9–24pts at matched compression; Milvus 2.6 `IVF_RABITQ` gets ~3x QPS — both materially past Ruflo's current "dispatch correctly between scalar/binary" fixes | qdrant.tech, milvus.io (vendor benchmarks, fetched directly) | B |
| Vespa ACORN-1 avoids the filtered-search latency spike structurally (filter-aware graph traversal); Ruflo's 12-07 fix addresses the symptom (escalating retry) not the structural cause | blog.vespa.ai | B |
| No mainstream agent framework (LangGraph, AutoGen/AG2, CrewAI, OpenAI Agents SDK) implements Raft/PBFT-style quorum consensus between agents, or coordinates KV-cache across agents — both are "be first," not "catch up," opportunities for Ruflo | direct framework inspection + arXiv:2604.03143 (TokenDance), arXiv:2510.24801 (Fortytwo) | A/B |

## Ruflo Current Capability

`ReasoningBank` (`v3/@claude-flow/neural/src/reasoning-bank.ts`) implements
the full RETRIEVE→JUDGE→DISTILL→CONSOLIDATE pipeline. RETRIEVE already
queries AgentDB's HNSW index (`searchWithAgentDB`) with a brute-force
fallback, tracked via `hnswRetrievalCount`/`bruteForceRetrievalCount`
counters (#1773). CONSOLIDATE's `deduplicateMemories()` had none of that —
a straight `for i / for j>i` double loop over every stored memory, every
night, for 200+ nights of accumulated Dream Cycle runs, with `this.memories`
only ever growing.

## Competitor Comparison

| Project | Memory dedup | Consensus | ANN delete handling |
|---|---|---|---|
| LangGraph | LangMem background consolidation, no documented dedup threshold found | Explicit developer graph edges, not applicable | N/A (pluggable store) |
| AutoGen (AG2) | No native dedup found | None — round-robin/random speaker selection via a single call, no sort-based anti-pattern | N/A |
| CrewAI | LanceDB-backed, ~0.85 cosine threshold (secondary source) | None — deliberately static sequential/hierarchical process, not a gap | N/A |
| OpenAI Agents SDK | None found — stateless by default | None — explicit tool-mediated handoffs, deliberate design choice | N/A |
| Qdrant/Milvus/Weaviate (closest ANN comparison) | N/A | N/A | Tombstone + lazy compaction (industry standard); Ruflo's `removePoint()` does neither — most naive of the documented strategies |

No row reads "None" without a reason attached: CrewAI/OpenAI's lack of
dynamic topology is a disclosed architectural choice, not a hidden gap;
LangGraph/AutoGen's dedup absence is a genuine, searched-and-confirmed gap.

## Hypothesis

Given a ReasoningBank memory store that grows across repeated nightly
CONSOLIDATE cycles, when `deduplicateMemories()` routes candidate-pair
generation through the already-wired AgentDB HNSW index (a top-K query per
entry) instead of an exhaustive O(n²) all-pairs cosine scan — falling back
to the exact original algorithm whenever AgentDB is unavailable — then the
number of `cosineSimilarity` comparisons performed should grow sub-
quadratically with memory-store size, subject to:
- every comparison that IS performed uses the identical exact
  cosineSimilarity + dedupThreshold + "keep higher quality" +
  memoryType-guard logic as the brute-force baseline;
- recall of true duplicate pairs (relative to brute force, on the same
  corpus) is measured and disclosed, not silently degraded;
- zero behavior change when AgentDB is unavailable;
- full package test suite shows 0 regressions outside new/changed tests.

## Benchmarks

Real `agentdb`/HNSW could not be installed in this sandboxed session
(root npm workspace peer-dep conflicts; targeted install of just the
`neural` package's own test deps — `vitest@2` — succeeded and was used for
everything else). Evaluation instead uses a deterministic, real-cosine
"oracle" stub standing in for AgentDB's `search()` (exact top-K by true
cosine similarity, not an approximation) — this measures the *algorithmic*
comparison-count reduction honestly; the wall-clock win beyond that depends
on AgentDB's own HNSW backend, already measured elsewhere in this repo
(`scripts/benchmark-intelligence.mjs`: ~1.9x–4.7x vs brute force above the
crossover), not re-measured here.

Synthetic clustered corpus (n=200: 150 unique singletons, 20 true-duplicate
pairs, 2 clusters of 5 near-identical members), `dedupCandidateK` sweep:

| dedupCandidateK | survivingClusters (172 = fully collapsed, matches brute force) | own cosineSimilarity calls |
|---|---|---|
| 2 | 178 (recall miss) | 172 |
| 4 | 174 (recall miss) | 562 |
| 8 | 172 (full recall) | 1,345 |
| 16 | 172 (full recall) | 2,855 |
| 32 | 172 (full recall) | 5,695 |

Brute-force ceiling at n=200: C(200,2) = 19,900 comparisons, fixed
regardless of cluster structure. Shipped default (`dedupCandidateK=20`)
clears full recall with margin over this corpus's max cluster size (5),
at a cost that stays sub-quadratic as n grows (O(n·k), k fixed) where
brute force is O(n²). Full detail: `.harness/bench-reasoningbank-dedup-2026-12-15.json`.

## Evaluation

6 new discriminating/control tests in
`v3/@claude-flow/neural/__tests__/reasoning-bank-dedup-hnsw.test.ts`:
stash-isolated against the real pre-fix baseline, 3 of 6 fail exactly as
predicted (searchWithAgentDB never invoked; the disclosed recall-miss
scenario instead finds the duplicate via exhaustive brute force) → 6/6 pass
on the candidate. Full `@claude-flow/neural` package suite: 191/191 passed
(185 pre-existing + 6 new), 0 regressions. `tsc --noEmit`: 114 pre-existing
errors byte-identical both ways (stash-isolated diff), all environmental
(missing `@types/node`/`agentdb` type declarations in this standalone
`tsc` invocation), 0 new errors, 0 in the new method bodies. **Correction
(post-adversarial-critique):** this session's own first count (116) was
off by 2 — the critic independently re-ran the same stash-isolated
comparison and got 114 both ways; the substantive "byte-identical"
conclusion is unaffected, only the cited absolute count. The critic also
found two real, non-blocking caveats in the HNSW-routed method's recall
profile (the AgentDB index shrinks mid-pass as duplicates are deleted,
not just bounded by a static `dedupCandidateK`; no safety-net fallback
to brute force if AgentDB degrades mid-pass, unlike `retrieve()`'s
established pattern) — both now disclosed as KNOWN LIMITATION comments
in-source, fixed forward this session.

## Darwin Results

Not routed through metaharness Darwin (local CLI unbuilt this session,
same recurring gap as 2026-11-23/11-28/12-01/12-02/12-06/12-07). Ran a
bounded local deterministic parameter sweep instead (see Benchmarks above)
— disclosed as a sweep, not claimed as an evolutionary search. Winner not
promoted over the shipped default; the sweep validates `dedupCandidateK=20`
rather than motivating a change, same "measured but not promoted" pattern
as 2026-11-18's cache-eviction weight and 2026-12-07's HNSW escalation
params.

## SOTA Proof & Witness

Evaluated: **ACCEPT** — real, reproducible fix; discriminating tests
stash-isolated against the true pre-fix baseline; byte-identical fallback
path; honestly-scoped benchmark (disclosed oracle-stub limitation, no
unsupported wall-clock multiplier claimed); independent adversarial
critique commissioned this session (see PR for its verdict; this gist is
not re-edited post-critique per the 2026-10-16 precedent — any correction
is recorded in the PR/issue thread and a future ledger note instead).

Session commit: 9c032d260830b225d9c75e995d664b1a8cdfe625
Branch: dream/2026-12-15-performance
Evaluation receipt: stash-isolated vitest run (3/6 fail baseline, 6/6
candidate) + full package suite (191/191) + tsc --noEmit (byte-identical
baseline/candidate) + metaharness mcp-scan (clean, 2 medium/1 low
pre-existing, 0 high)
Flywheel evidence: no local `.claude-flow/flywheel/` store in this
checkout — evidence retained via this gist, the issue, and the PR instead
(same as 2026-12-14 and several prior nights)
Darwin lineage: `.harness/bench-reasoningbank-dedup-2026-12-15.json`
(a parameter sweep, not an evolutionary lineage — see Darwin Results above)

Report SHA256: 4b14ea278a3f12301282970b40d5051f82f30d9c554547682d647a8145af11f5
Witness stamp: 2790edd008d8e29e74e4b606050fb1748585cd7f0b6fcbb1702463fb05c01160

Verifier procedure: fetch this gist's raw content, compute SHA256,
concatenate hash + session commit (no separator), compute SHA256 again;
result must equal the witness stamp above.

## Recommended Next Steps

1. **Primary**: extend the same HNSW-candidate-routing pattern to
   `detectContradictions()` and `mergePatterns()` (same file,
   deliberately deferred tonight to keep this diff to one conceptual
   change) — both run the identical O(n²) shape, `detectContradictions()`
   especially since it's enabled by default.
2. **Security** (deferred, well-scoped, ready to pick up): add
   `session_export: 'fileWrite'` to `MCP_TOOL_CAPABILITY`
   (`v3/@claude-flow/cli/src/mcp-tools/policy-enforcer.ts`) — confirmed by
   fresh code-read that `session_export`'s `writeFileSync` is already
   path-contained (the raw-path vuln this would suggest was already fixed),
   so the live gap is narrower than it first looked: purely a policy-
   classification miss when an operator sets `allowFileWrite: false`.
3. **Hive-mind** (deferred, well-scoped, ready to pick up): port the
   `isKnownVoter`-shaped guard 2026-12-14's own PR (#5396, not yet merged
   to `main`) added to `GossipConsensus.vote()`/`handleVoteMessage()` onto
   the identical unguarded pattern in `byzantine.ts:264` and `raft.ts:239`'s
   `vote()` methods — same shape, same "zero production callers today"
   defense-in-depth caveat. Also flag PR #5190 (Byzantine primary-
   impersonation fix, open since 2026-11-29) to a human: it is now both
   stale (>14 days, 0 substantive review) AND `mergeable_state: dirty`.
