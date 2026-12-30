# Intelligence Surface SOTA Report — 2026-12-02

TL;DR: Tonight's DEEP surface was Ruflo's RuVector Intelligence System (SONA, EWC++, MoE, HNSW, ReasoningBank) as of late 2026. Research surfaced two real, research-grounded gaps on that surface — but both turned out, on direct code verification, to need architectural judgment calls too large for one bounded night. Tonight's actual candidate is instead a SCAN-surface override: 23 of the 24 `browser_*` MCP tools were missing from `MCP_TOOL_CAPABILITY`, the exact same policy-bypass shape fixed for 5 `github_*` tools last night (merged, #5217). An independent adversarial critique caught an over-classification in the first draft (`browser_session-list` doesn't actually shell out) before commit — corrected to 23, not 24. Evaluated: baseline 56/59 → candidate 128/131 passing tests (same 3 pre-existing env failures both ways), `tsc --noEmit` byte-identical. ACCEPT-scoped, human review requested.

## What's New in 2026

| Finding | Source | Confidence |
|---|---|---|
| ReasoningBank distills memory from both success AND failure trajectories (contrastive "MaTTS" multi-attempt sampling), +8.3pp on WebArena | arXiv:2509.25140 (ICLR 2026); Google Research blog, 2026-04-21 | A |
| Self-evolving LLM agents suffer non-monotonic capability erosion across evolution channels (workflow/tool/model/memory); proposes dimension-specific regularization | arXiv:2605.09315, UIUC, 2026-05-12 | B (3rd-party summary, not PDF-verified numbers) |
| Flat (non-hierarchical) proximity graphs match HNSW recall at lower memory on 13 datasets 1M–100M vectors | arXiv:2412.01940 (FlatNav, v3 2026); corroborated by Percona's 6-engine benchmark, 2026-10 | A |
| Unified eval (400K+ instances) finds many LLM routers, including commercial ones, don't reliably beat simple baselines | arXiv:2601.07206 (LLMRouterBench, 2026) | A |
| Catastrophic forgetting in memory-augmented LLM agents remains an open, actively contested research problem — not solved-but-hidden | NeurIPS 2026 paper + arXiv:2608.28978 ("Selective Forgetting") | B |

## Ruflo Current Capability (verified by direct code read, not assumed)

- `ReasoningBank.distill()` (`v3/@claude-flow/neural/src/reasoning-bank.ts:460-532`) **already** stores both `'success'` and `'pitfall'` memory types from a single trajectory's verdict — the "discards failures" framing from an earlier dream-cycle finding (11-17) does **not** match current code. Real gap: no MaTTS-style multi-attempt contrastive distillation exists (`distill()`/`distillBatch()` are strictly per-trajectory).
- SONA's per-mode EWC consolidation snapshot (`getConsolidationSnapshot()`) is implemented by exactly 2 of 6 modes (`balanced`, `research`); `batch`/`edge`/`real-time` have none. This exact direction has now been attempted and **rejected 3x** (most recently 2026-11-27, effect size 0) — not reopened tonight without new evidence.
- New, deeper finding: `EdgeMode.learn()` and `RealTimeMode.learn()` both accept a required `ewcState: EWCState` parameter that is **never read** in either function body — these two modes apply zero EWC forgetting-prevention penalty during their own learning step. Distinct from the rejected direction (this is about the modes *consuming* state they're handed, not the manager producing snapshots). Verified: fixing it correctly would require designing a gradient-tracking substrate neither mode currently has (`computeEWCPenalty()` in `BalancedMode` depends on a private `gradientAccumulator` map these two modes don't maintain) — too large/judgment-heavy for tonight's bounded patch. Flagged for a future night with design time budgeted.
- `SONAManager.applyAdaptations()` checks latency against a hardcoded `0.05ms` literal plus a mode-name blocklist, while a separate, fully unread `maxLatencyMs` field is declared with 5 different per-mode defaults. On inspection the "obvious" fix is ambiguous: `0.05ms` is independently documented elsewhere (`real-time.ts`'s own `applyLoRA` docstring, and CLAUDE.md's measured "SONA Adaptation... target <0.05ms met") as a *different*, adaptation-step-specific target, not obviously the same budget `maxLatencyMs` represents. Flagged, not fixed — needs a semantics-clarification pass first.

## Competitor Comparison

| Competitor | Capability (continual learning / forgetting mitigation / routing / replay memory) | Grade | Source |
|---|---|---|---|
| Letta/MemGPT | Tiered core/archival/recall memory + async "sleep-time compute" consolidation; closest architectural parallel, but no independent quality evaluation published | B | docs.letta.com; Latent Space profile, 2026 |
| Zep/Graphiti | Bi-temporal knowledge-graph memory, published DMR/LongMemEval numbers; retrieval-layer only, no weight-level consolidation | B | arXiv:2501.13956 (2025), cited again 2026 |
| mem0 | Adaptive memory distillation with open LoCoMo/LongMemEval/BEAM benchmarks; extraction-layer, not forgetting-prevention | B | docs.mem0.ai, 2026 |
| LangGraph / CrewAI / AutoGen | No native continual-learning or forgetting mitigation; memory delegated to external stores, routing is handoff-based not learned | C | Comparison blogs (dev.to, DataCamp), 2026 |
| OpenAI Assistants→Responses | Assistants API sunset Aug 2026; no first-party forgetting-mitigation shipped | B | developers.openai.com migration guide |
| Qdrant/Weaviate/Milvus/LanceDB/Vespa | "Self-tuning" HNSW claims are industry-wide and unverified at vendor-doc level; no SONA-style continual adaptation layer claimed anywhere | C | 2026 vector-DB comparison posts |

Synthesis: Ruflo's HNSW layer is at parity, not ahead (own measured ~1.9x–4.7x crossover-dependent numbers are consistent with FlatNav's finding that hierarchy adds little at these scales). ReasoningBank sits in a crowded, comparably-evidenced field with mem0/Letta/Zep. The one plausible underexplored niche: combining EWC-style weight consolidation with MoE-gated routing *inside an agent orchestration framework* — no competitor implements learned expert-gating at all, and the academic record treats agent-forgetting as still-open — but this is medium-confidence since Ruflo's own EWC++/SONA has no independent third-party benchmark either.

## Hypothesis (frozen before evaluation)

Given the 24 `browser_*` MCP tool handlers, each of which was claimed to call `execBrowserCommand()` (`execFileSync` against the `agent-browser` CLI) directly inside its own MCP handler, when the ones proven to do so are added to `MCP_TOOL_CAPABILITY` as `'shell'`, then `checkCapabilityAllowed()` should deny each exactly when `policy.allowShell === false` (matching `terminal_execute` and the 5 `github_*` tools), subject to: zero regression to existing tests, every other tool/policy field byte-identical, and monotonic denial-only behavior. (Evaluation itself falsified part of the premise — see Evaluation.)

## Evaluation

Vitest 4.1.8, `@claude-flow/cli`. Stash-isolated baseline: 59 tests, 56 pass/3 fail (pre-existing `/nonexistent-dir-xyz/` environmental issue, unrelated). First-draft candidate (all 24 `browser_*` tools): 133 tests, 130 pass/3 fail. Independent adversarial critique (fresh-context, own stash/pop + tsc reproduction) found a real over-classification: `browser_session-list`'s handler only reads an in-memory `browserSessions` Map and never calls `execBrowserCommand()` — zero shell capability, contradicting the hypothesis's own "proven by file:line trace" standard. Corrected to 23 tools (removed `browser_session-list`, added a regression-guard test confirming it stays unclassified). Final candidate: 131 tests, 128 pass/3 fail — same 3 pre-existing failures by name both times. `tsc --noEmit`: byte-identical 534 pre-existing errors (unbuilt `cli-core` sibling) both ways, 0 in either changed file. The critique also flagged, as a disclosed-not-fixed scope caveat, that `browser_act` independently drives LLM-provider network egress via its own loopback proxy that this `'shell'`-only classification doesn't gate.

## Darwin Results

Skipped — binary table-membership fix, no continuous tunable parameter, consistent with every such fix since 2026-11-14.

## SOTA Proof & Witness

```
Session commit:              d76790119134fe82d847e0ebced8fa16389cdbd7
Gist SHA-256 (pre-witness):   bf5af671329d8fc58141e40a9b66bc98cbdea398804bf1550fa280a2d78edb1d
Witness stamp:                518ab6c232f2445f066d3ffc788a413a6b93191c048208711a929067caa89bf7
```

Verifier procedure: (1) fetch this file as committed before this witness block existed (or recompute by removing this block and re-hashing — the pre-witness hash above is of the file's content up to and excluding this witness block); (2) compute SHA-256 of that content; (3) concatenate hash + session commit; (4) compute SHA-256 again; (5) result must equal the witness stamp above. Evaluation receipt identity: stash-isolated vitest run, `__tests__/mcp-policy-enforcer.test.ts`, candidate 128/131 pass vs baseline 56/59 pass, `tsc --noEmit` byte-identical. Flywheel evidence identity: none (no `.claude-flow/flywheel/` store exists in this checkout). Darwin lineage identity: none (skipped, binary table-membership fix).

## Recommended Next Steps

1. Scope a future night to design (not just wire) EWC-penalty consumption for `EdgeMode`/`RealTimeMode` — requires a lightweight gradient-tracking substrate for these two modes first; do not re-attempt the already-3x-rejected "add a 4th/5th `getConsolidationSnapshot()` mode" direction.
2. Resolve the `maxLatencyMs` vs. hardcoded `0.05ms` semantics ambiguity in `SONAManager.applyAdaptations()` with a documentation/design pass before attempting a fix — two independently-documented targets currently coexist unreconciled.
3. Audit the remaining disclosed-but-untraced MCP capability-table gaps: the ~9 `fetch(`/~22 `writeFileSync` sites, `runArgv()`'s callers for CVE-2026-55887-style argv injection, and `browser_act`'s own untracked LLM-provider network egress (needs a `'network'` tag this patch deliberately didn't add). The capability-table pattern has now closed `terminal_execute`, `http_fetch`, `hooks_fast-apply`/`hooks_codemod`, 5 `github_*`, and 23 `browser_*`; this remaining list is the best-scoped near-future security candidate.
4. Consider budgeting an EWC++/SONA benchmark against LoCoMo or LongMemEval — every competitor comparison above is confidence-limited by the same gap: no independent third-party evaluation exists for Ruflo's own memory-quality claims either.

**Human review requested. Not merged. Not self-promoted.**

## Addendum (2026-12-03)

A follow-up commit (72669a3) pushed directly to this PR's branch found a 3rd `browser_*` source file — `browser-session-tools.ts` (pre-existing, 424 lines, not introduced by either commit) — with 5 more handlers (`browser_session_record`/`browser_session_end`/`browser_session_replay`/`browser_template_apply`/`browser_cookie_use`) that genuinely shell out via that file's own `shell()`/`ruvector()` helpers. Independently re-verified by reading all 5 handler bodies directly before accepting. **Total classified is 28 `browser_*` tools, not 23** — this gist's body above, written before that commit, undercounts and is left as the original record; this addendum is the correction. Full test suite: 144/147 pass (same 3 pre-existing env failures) once `@claude-flow/cli-core` is built locally — its missing `dist/` (gitignored, a local partial-install artifact) had caused the new regression-guard test to fail with a module-resolution error, not a logic issue in the commit.
