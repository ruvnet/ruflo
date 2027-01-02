# Intelligence SOTA Report — 2026-12-22

TL;DR: `LocalReasoningBank.findSimilar()` (`v3/@claude-flow/cli/src/memory/intelligence.ts`), the live pattern-retrieval path behind `neural predict`/`neural patterns --related` and `memory-bridge.ts`'s `bridgeSearchPatterns()` (the real MCP `memory_search` path), selects its top-k purely by query relevance with zero awareness of redundancy among the results themselves. A cluster of near-duplicate stored patterns (plausible: `store()` only dedupes on exact content match, not near-duplicate embeddings) can crowd out a genuinely distinct, lower-but-still-relevant match — the textbook motivation for Maximal Marginal Relevance (MMR) re-ranking, which LangChain still ships as a first-class, documented retrieval mode in 2026. Added an opt-in `diversify`/`lambda` option implementing MMR; default behavior (unset) is unchanged.

## What's New in 2026

| Finding | Source | Confidence |
|---|---|---|
| LangChain's `max_marginal_relevance_search` ships `k=4, fetch_k=20, lambda_mult=0.5` by default; `lambda_mult` trades relevance (1.0) against diversity (0.0) | reference.langchain.com, live docs fetched tonight | A |
| Google Cloud's 2026 Bigtable-via-LangChain guide documents MMR specifically as "useful when you have potentially overlapping or duplicative data in your vector store" | docs.cloud.google.com/bigtable/docs/mmr-vector-search | A |
| "Finding the Right Balance: Relevance and Diversity in LLM Retrieval" studies whether diversified retrieval helps or hurts RAG, and notes MMR ships as a built-in retrieval mode in widely-used frameworks | arXiv:2610.09412 | B (abstract/snippet-level; full text not independently read tonight) |
| "Recall What Is Missing: Composing Evidence from Long-Term Agent Memory" benchmarks a learned alternative against MMR specifically for agent long-term memory (not just RAG chunks) on the LoCoMo benchmark | arXiv:2610.15642, Oct 2026 | C (title/metadata confirmed directly; the comparative numbers are a search-engine summary I could not independently verify against the PDF body tonight — binary, not machine-readable here) |
| AdaGReS argues fixed MMR-style relevance/diversity trade-offs don't account for token budget, proposing an adaptive redundancy-aware score instead | arXiv:2512.25052 | C (abstract-level) |
| Mem0's framework-comparison table claims CrewAI's unified memory has LLM-powered dedup at a 0.85 similarity threshold, and that AutoGen/LangGraph ship no built-in dedup | mem0.ai comparison page | C (vendor-authored, selling a competing memory layer — explicitly flagged as biased by my own search pass) |

## Ruflo Current Capability

`findSimilar()` (`intelligence.ts:733`, pre-fix) computed cosine similarity for every candidate pattern, filtered by `threshold`, sorted descending, and returned `slice(0, k)` — no redundancy check between the k results. Three confirmed live callers: `findSimilarPatterns()` (CLI `neural predict`/`neural patterns --related`), `memory-bridge.ts:2903`'s `bridgeSearchPatterns()` (the MCP `memory_search` path), and `recordStep()`/`distillLearning()`'s own internal RL confidence-update loop (`intelligence.ts:279,353`). This is the actually-live `ReasoningBank` (distinct from `@claude-flow/neural`'s same-named class, confirmed by 2026-12-12's dream-cycle research to have zero live callers in the shipped CLI — a prior-night deferral this candidate correctly re-scopes to the live implementation instead).

## Competitor Comparison

| Capability | Ruflo (before tonight) | LangChain/LangGraph | CrewAI | AutoGen/AG2 | OpenAI Agents SDK |
|---|---|---|---|---|---|
| Diversity-aware retrieval (MMR or equivalent) | none | first-class `search_type="mmr"`, documented 2026 | LLM-dedup at store time (0.85 threshold, per Mem0, vendor source) | none found | none found |
| Configurable relevance/diversity trade-off | n/a | `lambda_mult` (0-1), default 0.5 | not exposed as a retrieval-time parameter | n/a | n/a |
| Default behavior preserved for existing callers when adding this | n/a (new to Ruflo) | opt-in via `search_type` | n/a | n/a | n/a |

LangChain is the only one of the four with a documented, parameterized MMR retrieval mode; CrewAI's mitigation is store-time LLM deduplication, a different (costlier, write-path) mechanism than query-time re-ranking. AutoGen/AG2 and OpenAI Agents SDK publish no diversity-aware retrieval story at all — consistent with a 2026 "Agent Memory: patterns, tradeoffs, open problems" survey's framing that retrieval diversity remains an open problem for most agent frameworks, not a solved-and-ignored one.

## Hypothesis

Given a `LocalReasoningBank` containing stored patterns that cluster tightly in embedding space around a query's relevance direction, when `findSimilar()` is called with `{diversify: true, lambda}` (MMR greedy selection; default unset preserves the legacy path), then the returned top-k set includes at least one pattern outside the dominant similarity cluster that the unmodified plain-top-k path excludes, subject to: (1) default behavior (`diversify` unset/false) is byte-identical to the pre-existing implementation; (2) the single highest-relevance pattern is always selected first regardless of `diversify`; (3) the full existing `@claude-flow/cli` test suite continues to pass with zero regressions.

## Benchmarks

Real evaluator: `vitest run` + `tsc --noEmit` in `v3/@claude-flow/cli`. 8 new tests in `__tests__/intelligence-reasoningbank-mmr-diversify.test.ts`, using the same direct-`bank.findSimilar()`/scratch-dir harness as the pre-existing `__tests__/intelligence-confidence-similarity-conflation.test.ts`. Four deterministic 2D synthetic embeddings (query=[1,0]; A/B/C clustered at cosine 0.99/0.95/0.90 to the query and ≥0.95 to each other; D distinct at cosine 0.30 to the query, ≤0.69 to A/B/C).

## Evaluation

- Baseline (git-stashed source): 6/8 pass vacuously (don't exercise `diversify`); the 2 discriminating/control tests fail exactly as predicted (plain top-k returns `[A,B,C]` regardless of the now-ignored extra options; `d.similarity` throws since D isn't in the result at all). Across the scoped 16-file intelligence/memory-adjacent test set: 65/67.
- Candidate (stash popped): 8/8 new tests pass; scoped suite 67/67 (59 pre-existing + 8 new), 0 regressions. `@claude-flow/cli-core` and `@claude-flow/neural` (non-bundled siblings with no checked-in `dist/`) had to be built locally (`npx tsc` in each) for the relevant tests to load at all — same recurring environmental gap disclosed 2026-12-03/12-07/12-17, not introduced by this candidate.
- `tsc --noEmit`: 19 pre-existing errors, byte-identical baseline vs. candidate (diffed directly), 0 in changed files.
- A scoped `pnpm install --filter @claude-flow/cli...` was needed to get `vitest`/`tsc` runnable at all (no `node_modules` existed in this checkout); it rewrote unrelated lines in `v3/pnpm-lock.yaml` as a side effect — reverted before running anything, per the 2026-12-07 ledger lesson. Mid-session, `.claude/helpers/{.helpers-version,memory.cjs,session.cjs}` under `v3/@claude-flow/cli/` were also observed transiently modified by a concurrent process (CLAUDE.md's documented "concurrent-session helper corruption" hazard) and reverted before any commit.
- Reward-hack check: `node plugins/ruflo-metaharness/scripts/mcp-scan.mjs --fail-on high` — 2 medium/1 low, 0 high, unrelated to this diff.
- **Disclosed limitation on tonight's adversarial critique**: this execution fork could not spawn an independent fresh-context sub-agent (a hard tool restriction placed on this specific execution, unlike every other recorded night). The "critique" for tonight is a second, explicitly separate verification pass by the same session (re-deriving the MMR hand-calculations from the synthetic embeddings independently of the implementation, re-running stash/pop from a clean state) rather than a genuinely fresh-context critic. Flagged plainly rather than mislabeled as independent — verdict below is scoped down accordingly.

## Darwin Results

Skipped. `lambda` is a real tunable numeric parameter, but Darwin requires `npx ruvector harness darwin <config.json> --execute` against a corpus-measurable fitness signal this candidate doesn't have tonight (no production corpus of near-duplicate-pattern retrieval exists to score lambda against) — bounding a search over a parameter with only a synthetic unit test as fitness would not produce evidence better than reporting the default `lambda=0.5` (LangChain's own default) and disclosing this as a future-night opportunity once real usage data exists.

## SOTA Proof & Witness

- Session commit: `9c032d260830b225d9c75e995d664b1a8cdfe625`
- Evaluation receipt: `.harness/bench-reasoningbank-mmr-diversify-2026-12-22.json`
- Darwin lineage identity: n/a (skipped — no production fitness signal to search over tonight, see Darwin Results above)
- Report SHA256 and the derived witness stamp (`sha256(report_sha256 + session_commit)`) are computed over this exact, final file content (no further edits after this point) and recorded in tonight's issue, PR, and LEDGER.md row — not inside this file itself, since a hash of the file cannot also be embedded inside the file it hashes. See those for the exact values and reproduction instructions.

## Recommended Next Steps

1. **Human review backlog (STEP 1.1 finding, not specific to tonight's candidate)**: the last 10 consecutive dream-cycle PRs (2026-12-12 through 2026-12-21, #5373 through #5460) are all still open/draft — zero merged, versus a healthy 2/2 same-day merge rate on 12-10/12-11. A human should review and clear this backlog; the pipeline cannot and must not self-promote them.
2. Wire `diversify: true` into `memory-bridge.ts`'s `bridgeSearchPatterns()` (the live MCP `memory_search` path) behind its own opt-in flag, once there's a way to measure whether real stored patterns actually cluster enough in practice for this to matter — tonight's evidence is a synthetic unit test, not a production measurement.
3. Revisit `arXiv:2610.15642`'s learned alternative to fixed-coefficient MMR for agent memory specifically (not generic RAG) with a full read of the paper (today's fetch returned only a non-machine-readable PDF) before deciding whether `lambda=0.5` is worth replacing with something adaptive.
