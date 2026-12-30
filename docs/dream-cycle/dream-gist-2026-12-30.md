# Embedding-Batch SOTA Report — 2026-12-30

TL;DR: `TransformersEmbeddingService.embedBatch()` (`v3/@claude-flow/embeddings/src/embedding-service.ts:443`) called the ONNX feature-extraction pipeline once *per text* in a loop, instead of batching — the only one of this file's 4 `embedBatch()` implementations (OpenAI, Transformers, Mock, AgenticFlow) that regressed the "split cached/uncached, call once" pattern the sibling three already use. Fixed to call the pipeline once with the full uncached-text array, verified against the real, installed `@huggingface/transformers@4.2.0` source (not just docs) for row-major batched-tensor semantics. Separately found and disclosed (not fixed, scope discipline): two live CLI/MCP call sites (`neural-tools.ts`, `hooks-tools.ts`) pass an invalid `provider: 'onnx'` value that always throws inside a swallowing try/catch, so their "local ONNX" fallback tier never actually activates today — a distinct, real bug.

## What's New in 2026

| Finding | Source | Confidence |
|---|---|---|
| Provider-level prompt caching saves 41-80% input cost on long/stable prefixes in agentic loops; full-context caching can *increase* latency from dynamic tool-call writes | [Don't Break the Cache, arXiv:2601.06007](https://arxiv.org/html/2601.06007v2) | A |
| OpenAI `prompt_cache_key` + cache-hit-rate dashboard (Sept 2026) cuts TTFT up to 80%, input cost up to 90% | [OpenAI cookbook](https://developers.openai.com/cookbook/examples/prompt_caching_201), [better prompt caching for GPT-6](https://openai.com/index/better-prompt-caching-for-gpt-6/) | B |
| `@huggingface/transformers`' `feature-extraction` pipeline's `_call(texts, {pooling,normalize})` accepts `string\|string[]`, batches tokenization+model+pooling, returns one pooled row per text, row-major flat `.data` reshaped by `.dims` via `tolist()` | direct read of installed `@huggingface/transformers@4.2.0` `src/pipelines/feature-extraction.js` + `src/utils/tensor.js` | A |
| AutoGen/AG2 has published no parallel-execution or latency/cost benchmark in the last 12 months — narrative shifted to accuracy/leaderboards (GAIA) | [MS Research](https://www.microsoft.com/en-us/research/articles/autogen-update-complex-tasks-and-agents/) | B (stale, outside window) |
| No competitor ships a standardized, cross-comparable ANN/HNSW benchmark — public numbers disagree by dataset/hardware | [AIMultiple](https://aimultiple.com/open-source-vector-databases), [ComputingForGeeks](https://computingforgeeks.com/qdrant-weaviate-milvus-pgvector/) | C |

## Ruflo Current Capability

`embedding-service.ts` ships 4 `embedBatch()` implementations. `OpenAIEmbeddingService` (line 258) and `AgenticFlowEmbeddingService` (line 748) both split texts into cached/uncached up front and make exactly one batched call for the uncached slice. `MockEmbeddingService`'s loop is harmless (sync, no I/O). Only `TransformersEmbeddingService` (line 443, pre-fix) looped `await this.pipeline(text, ...)` per uncached text — the file's own header documents a "Batch embedding: <500ms for 10 items" target (line 11) that the unbatched loop structurally worked against for this one provider.

## Competitor Comparison

| Framework | Performance claim (batching / cache accounting) | Source | Grade |
|---|---|---|---|
| **Ruflo (post-fix)** | All 4 embedding providers now batch cached/uncached splitting consistently; 3 provider files already fixed prompt-cache cost accounting (Anthropic/OpenAI/Google, 11-30/12-05/12-10) | this repo | A (self-measured) |
| LangGraph | No framework-native embedding/call batching claim; community third-party "plan-level" cache library claims 93% token-cost cut (small-N, single model) | [arXiv:2601.06007](https://arxiv.org/html/2601.06007v2) (provider caching mechanics, A); [dev.to](https://dev.to/smartass4ever/how-i-cut-my-langgraph-agents-token-costs-by-93-with-one-import-7b5) (C) | A/C |
| AutoGen (Microsoft) | No perf/parallelism/batching benchmark published in 12 months; positioning moved to capability leaderboards | [MS Research](https://www.microsoft.com/en-us/research/articles/autogen-update-complex-tasks-and-agents/) | B (stale) |
| CrewAI | Ships real `usage_metrics` cost instrumentation; third-party parallel-fanout speedup claims (6-8x) are disputed by a competing vendor's own benchmark | [CrewAI docs](https://docs.crewai.com/v1.15.22/en/concepts/flows.md) (B); [markaicode](https://www.markaicode.com/vs/langgraph-vs-crewai-multi-agent-production/) (C) | B/C |
| OpenAI Agents SDK | Official: prompt caching cuts TTFT 80%/cost 90%; parallel fan-out is explicitly caller-managed (`asyncio`), not a native primitive — a documented scope choice | [OpenAI cookbook](https://developers.openai.com/cookbook/examples/prompt_caching_201); [GH issue #2056](https://github.com/openai/openai-agents-python/issues/2056) | B |

Why the near-"None" rows aren't oversights: **AutoGen** — genuine open gap; Microsoft's own performance messaging moved to Azure AI Foundry/Semantic Kernel, leaving AutoGen itself unbenchmarked on cost/latency for 12+ months. **CrewAI** — solved-but-unpublished-rigorously; they instrument cost (`usage_metrics`, `max_rpm`/`max_tokens` budgets) but have never shipped a first-party, methodology-disclosed fan-out benchmark, and third-party numbers contradict each other. **OpenAI** — deliberately avoided at the framework layer; `handoffs` stays single-target by design, pushing parallelism to caller code (their own cookbook recommends manual `asyncio`).

## Hypothesis

Given a batch of N texts passed to `TransformersEmbeddingService.embedBatch()` with U ≤ N uncached entries, when the ONNX feature-extraction pipeline is invoked once with the full array of U uncached texts instead of once per text, then pipeline invocations should drop from U to at most 1 (0 when U=0), while per-text embedding values and original-order reconstruction remain identical to U individual `embed()` calls, subject to: cache hit/miss accounting unchanged; full package test suite stays green; `tsc` clean.

**Result: evaluated, ACCEPT (post-critique).**

## Benchmarks / Evaluation

Real evaluator: `vitest run` (v4.1.8) in `v3/@claude-flow/embeddings`, plus `tsc --noEmit`. New file `src/transformers-embed-batch.test.ts` (7 tests: 5 discriminating, 2 control), mocking `./transformers-loader.js` with a per-text deterministic row function independent of the implementation under test. Baseline (`git stash` on the one implementation file): **5/7 pass, 2/7 fail exactly as predicted** (both call-count assertions: expected 1 pipeline call, baseline made 5 / 2 respectively — correctness/order/edge-case tests pass on baseline too, since the old loop was logically correct, just unbatched). Candidate: **7/7 pass**. Full `@claude-flow/embeddings` suite: **101/101** (94 pre-existing + 7 new), 0 regressions. `tsc --noEmit` clean both ways. `mcp-scan.mjs --fail-on high`: 2 medium/1 low/0 high, byte-identical to recent prior nights (unrelated repo-wide findings).

Independent adversarial critique (fresh-context subagent — own read of the diff, own read of the test file to rule out a rigged mock, own `git stash`/pop reproduction, own independent read of the installed `@huggingface/transformers` source, own reachability greps): **CONFIRMED-WITH-CAVEATS**. Confirmed byte-identical baseline/candidate/full-suite/tsc numbers, confirmed the mock is not circular (`rowFor()` never touches production code), confirmed the real pipeline's batching semantics independently. Two caveats: (1) `TransformersEmbeddingService` itself **is** live in production — `v3/@claude-flow/hooks/src/reasoningbank/index.ts:945-955` constructs it with `provider:'transformers'` — but only ever calls `.embed()`, never `.embedBatch()`, so tonight's specific fix is still latent until a batch-shaped caller exists; (2) a duplicate-text edge case (`texts=['a','a']`) recomputes the embedding twice rather than deduping — correct but redundant, and pre-existing behavior (the old loop had the same redundancy), not a regression.

**Disclosed, not fixed** (scope discipline — kept tonight's patch to one file/one mechanism given the 0-of-17+-merged backlog, see Recommended Next Steps): (1) `embedBatch()` itself has no currently-wired *batch-shaped* production caller — every live `@claude-flow/cli`/`@claude-flow/hooks` call site calls `.embed()` singly; (2) both `neural-tools.ts` and `hooks-tools.ts` pass `provider: 'onnx'` to `createEmbeddingService()`, but `'onnx'` is not a member of `EmbeddingProvider` (`types.ts:22`: `'openai'|'transformers'|'mock'|'agentic-flow'|'rvf'`) — the call always throws `Unknown embedding provider: 'onnx'`, silently caught by the surrounding try/catch, so their "local ONNX" fallback tier never activates; (3) `@claude-flow/memory`'s `MigrationEngine.embedBatch()` — whose own comment literally says "true batch API... memory_import_claude hot path" — has no caller outside its own package's exports/tests, and is a different, generic-injected-callback method unrelated to `@claude-flow/embeddings` (confirmed by the critic: zero imports of `@claude-flow/embeddings` anywhere in `@claude-flow/memory`), so neither side of that intended wiring is complete today; (4) `embedding-service.ts` was already 1188 lines pre-fix, over the repo's 500-line guideline, now +19 net (pre-existing, not introduced tonight).

## Darwin Results

**Skipped — no tunable parameter.** Batching rewrite with a correctness-preserving behavior change, not a value to sweep; same precedent as every binary/structural fix since 2026-11-14.

## SOTA Proof & Witness

See Witness section below. Carrying forward the process caveat disclosed 2026-12-29 and reconfirmed since: this prompt's STEP 16 witness-verification procedure is structurally unsatisfiable (GIST_HASH is computed before the Witness section exists, then the file is rewritten to include it) — not re-litigated in depth here, flagged again briefly so it isn't mistaken for newly resolved.

## Recommended Next Steps

1. **Fix the `provider: 'onnx'` invalid-value bug** in `neural-tools.ts` and `hooks-tools.ts` (should be `'transformers'`) — small, 2-file, directly unblocks a silently-dead local-embedding fallback tier.
2. **Wire `MigrationEngine.batchEmbeddingGenerator`** to a real `TransformersEmbeddingService.embedBatch()` call, or document why it's deployment-configured — its own in-code comment describes an intent ("`memory_import_claude` hot path") that matches neither side's current wiring.
3. **Prioritize review throughput**: 0 of the last 17+ Dream Cycle PRs have merged since 2026-12-11 (19 nights now, per `git ls-remote`/`gh api` checked tonight) — flagged repeatedly, still unresolved; tonight's candidate was kept to 1 file / ~26 changed lines specifically to minimize review friction.

## Witness

- Session commit: `30b91e8f1f8c2eb875a0dfb2105970918bce5bdc`
- Report SHA256: `c28298084812782fb7849fe5b7d21799943406c08f55328bef306350865f3044` (computed on this file before this Witness section's hash/stamp values were filled in — see verifier-procedure caveat below)
- Witness stamp: `0d098ffec9158f26376134311a69eacb6e8ca65d2dbff74a0f9b9db631c1dae8`
- Evaluation receipt identity: `v3/@claude-flow/embeddings/src/transformers-embed-batch.test.ts` (baseline 5/7 pass, 2/7 fail [both call-count discriminating tests]; candidate 7/7; full suite 101/101, 0 regressions; `tsc --noEmit` clean both ways).
- Flywheel evidence identity: `.harness/bench-embedbatch-onnx-2026-12-30.json`.
- Darwin lineage identity: none — skipped, no tunable parameter.

Verifier procedure (carrying forward the structural caveat disclosed 2026-12-29, reconfirmed, not newly resolved here): fetch this file at the commit it was added in, compute its SHA256, concatenate with the session commit above, compute SHA256 again — the result is claimed to equal the witness stamp, but as literally stated this cannot succeed for this or any prior night's gist, because GIST_HASH is necessarily computed on the file *before* this Witness section's final values are known.
