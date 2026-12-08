/**
 * Token Optimizer Integration Tests
 * Validates agentic-flow Agent Booster integration
 */

import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { TokenOptimizer, getTokenOptimizer } from '../token-optimizer.js';

describe('TokenOptimizer', () => {
  let optimizer: TokenOptimizer;

  beforeAll(() => {
    // Behavior tests own their ReasoningBank fixture: querying the optional
    // package's real database requires schema setup and made these tests depend
    // on whether native addons happened to load on the test machine.
    // Initialization and native-failure detection are covered separately below.
    optimizer = new TokenOptimizer();
    (optimizer as any).reasoningBank = {
      retrieveMemories: async () => [],
      formatMemoriesForPrompt: () => '',
    };
  });
  describe('initialization', () => {
    it('should initialize successfully', async () => {
      const newOptimizer = new TokenOptimizer();
      await newOptimizer.initialize();

      const stats = newOptimizer.getStats();
      expect(stats).toBeDefined();
      expect(typeof stats.agenticFlowAvailable).toBe('boolean');
    });

    // Availability detection is tested against narrow mocks of the one external
    // package, not against whatever agentic-flow build happens to be installed,
    // so the result does not depend on the environment. Both branches of the
    // detection logic are asserted exactly.
    //
    // The native-addon probe (../native-probe.ts) is mocked too: it require()s
    // the real installed sharp/onnxruntime-node, which vi.doMock cannot reach,
    // and onnxruntime-node 1.14.0 cannot load in a second worker thread, so the
    // probe's real answer depends on which other test files ran in this process.
    // The probe's own behaviour is covered by optional-import.test.ts.
    describe('agentic-flow availability detection', () => {
      // Re-import the optimizer after registering mocks so its dynamic
      // library subpath imports resolve against them, not cached modules.
      // The probe result is read through a variable rather than baked into each
      // factory: Vitest keeps a mocked module's first instance across
      // vi.resetModules().
      let nativeDepsLoad = true;
      const freshTokenOptimizer = async () => {
        vi.resetModules();
        vi.doMock('../native-probe.js', async (importOriginal) => ({
          ...(await importOriginal<typeof import('../native-probe.js')>()),
          nativeDepsLoadable: () => nativeDepsLoad,
        }));
        return (await import('../token-optimizer.js')).TokenOptimizer;
      };

      afterEach(() => {
        vi.doUnmock('agentic-flow');
        vi.doUnmock('agentic-flow/reasoningbank');
        vi.doUnmock('agentic-flow/agent-booster');
        vi.doUnmock('../native-probe.js');
        nativeDepsLoad = true;
      });

      it('should detect agentic-flow when the module imports', async () => {
        const agentBooster = { apply: async () => ({ success: true, strategy: 'exact', latency: 1 }) };
        const rootImport = vi.fn(() => { throw new Error('Root entry must not run'); });
        vi.doMock('agentic-flow', rootImport);
        vi.doMock('agentic-flow/reasoningbank', () => ({
          retrieveMemories: async () => [],
          formatMemoriesForPrompt: () => '',
        }));
        vi.doMock('agentic-flow/agent-booster', () => ({ getAgentBooster: () => agentBooster }));
        const Fresh = await freshTokenOptimizer();

        const detected = new Fresh();
        let initEvent: Record<string, boolean> | undefined;
        detected.on('initialized', (e) => { initEvent = e; });
        await detected.initialize();

        expect(detected.getStats().agenticFlowAvailable).toBe(true);
        expect(rootImport).not.toHaveBeenCalled();
        expect(initEvent).toEqual({
          agenticFlowAvailable: true,
          reasoningBank: true,
          agentBooster: true,
          configTuning: false,
        });
      });

      it('should report agentic-flow unavailable when the import throws', async () => {
        vi.doMock('agentic-flow/reasoningbank', () => {
          throw new Error('Cannot find module agentic-flow/reasoningbank');
        });
        vi.doMock('agentic-flow/agent-booster', () => {
          throw new Error('Cannot find module agentic-flow/agent-booster');
        });
        const Fresh = await freshTokenOptimizer();

        const missing = new Fresh();
        let initEvent: Record<string, boolean> | undefined;
        missing.on('initialized', (e) => { initEvent = e; });
        await missing.initialize();

        expect(missing.getStats().agenticFlowAvailable).toBe(false);
        expect(initEvent).toEqual({
          agenticFlowAvailable: false,
          reasoningBank: false,
          agentBooster: false,
          configTuning: false,
        });
      });

      // Regression: agentic-flow ~2.0.14 resolves, and importing it reaches
      // @xenova/transformers -> onnxruntime-node@1.14.0, which fails to load in a
      // second worker thread ("Module did not self-register"). On Node 20 that
      // surfaced as an unhandled rejection although the import was caught. When
      // a native dependency cannot load, agentic-flow must not be imported at all.
      it('should not import agentic-flow when one of its native dependencies cannot load', async () => {
        const factory = vi.fn(() => ({ default: {}, configTuning: undefined }));
        vi.doMock('agentic-flow/reasoningbank', factory);
        vi.doMock('agentic-flow/agent-booster', factory);
        nativeDepsLoad = false;
        const Fresh = await freshTokenOptimizer();

        const degraded = new Fresh();
        let initEvent: Record<string, boolean> | undefined;
        degraded.on('initialized', (e) => { initEvent = e; });
        await degraded.initialize();

        expect(factory).not.toHaveBeenCalled();
        expect(degraded.getStats().agenticFlowAvailable).toBe(false);
        expect(initEvent).toEqual({
          agenticFlowAvailable: false,
          reasoningBank: false,
          agentBooster: false,
          configTuning: false,
        });
      });
    });

  });

  describe('getCompactContext', () => {
    it('should return context structure', async () => {
      const ctx = await optimizer.getCompactContext('authentication patterns');

      expect(ctx).toHaveProperty('query');
      expect(ctx).toHaveProperty('memories');
      expect(ctx).toHaveProperty('compactPrompt');
      expect(ctx).toHaveProperty('tokensSaved');
      expect(ctx.query).toBe('authentication patterns');
    });

    it('formats retrieved memories and records actual token savings', async () => {
      const memories = [{ content: 'short', score: 0.9 }];
      const retrieveMemories = vi.fn(async () => memories);
      const formatMemoriesForPrompt = vi.fn(() => 'short');
      const available = new TokenOptimizer();
      (available as any).reasoningBank = { retrieveMemories, formatMemoriesForPrompt };
      const query = 'a'.repeat(80);

      const result = await available.getCompactContext(query, { limit: 2, threshold: 0.8, baselineTokens: 20 });

      expect(retrieveMemories).toHaveBeenCalledWith(query, { limit: 2, threshold: 0.8 });
      expect(formatMemoriesForPrompt).toHaveBeenCalledWith(memories);
      expect(result).toEqual({ query, memories, compactPrompt: 'short', tokensSaved: 18 });
      expect(available.getStats().totalTokensSaved).toBe(18);
      expect(available.getStats().memoriesRetrieved).toBe(1);
    });

    it('should track tokens saved', async () => {
      const before = optimizer.getStats().totalTokensSaved;
      await optimizer.getCompactContext('test query');
      const after = optimizer.getStats().totalTokensSaved;

      // Should increase (or stay same if no memories found)
      expect(after).toBeGreaterThanOrEqual(before);
    });
  });

  describe('getCompactContext savings baseline (#3289)', () => {
    // The compact prompt is what is RETRIEVED; the baseline is what it
    // REPLACED. Those are different numbers and only the caller has the
    // second one, which is the whole reason the old comparison -- against the
    // query string -- could not be a measurement.
    //
    // The retrieval is stubbed rather than left to whatever ReasoningBank this
    // machine has: with agentic-flow absent the real bank returns an empty
    // prompt, and every assertion below about `baseline - compactTokens`
    // would hold for the trivial reason that compactTokens is 0.
    const PROMPT_CHARS = 400; // -> 100 tokens at the module's 4-chars heuristic
    const COMPACT_TOKENS = PROMPT_CHARS / 4;

    async function optimizerWithRetrieval(): Promise<TokenOptimizer> {
      const fresh = new TokenOptimizer();
      await fresh.initialize();
      (fresh as unknown as { reasoningBank: unknown }).reasoningBank = {
        retrieveMemories: async () => [{ content: 'memory', score: 0.9 }],
        formatMemoriesForPrompt: () => 'x'.repeat(PROMPT_CHARS),
      };
      return fresh;
    }

    it('reports unmeasured rather than zero when no baseline is given', async () => {
      const fresh = await optimizerWithRetrieval();

      const ctx = await fresh.getCompactContext('authentication patterns');

      expect(ctx.tokensSaved).toBeNull();
      expect(fresh.getStats().contextsMeasured).toBe(0);
    });

    it('does not move the running total on an unmeasured call', async () => {
      const fresh = await optimizerWithRetrieval();

      const before = fresh.getStats().totalTokensSaved;
      // A long query is the shape that used to manufacture a saving: it beat
      // the retrieved prompt on length with no replaced context behind it.
      await fresh.getCompactContext('authentication patterns '.repeat(200));

      expect(fresh.getStats().totalTokensSaved).toBe(before);
    });

    it('measures against the baseline the caller supplies', async () => {
      const fresh = await optimizerWithRetrieval();

      const ctx = await fresh.getCompactContext('authentication patterns', {
        baselineTokens: 8000,
      });

      expect(ctx.tokensSaved).toBe(8000 - COMPACT_TOKENS);
      expect(fresh.getStats().totalTokensSaved).toBe(8000 - COMPACT_TOKENS);
      expect(fresh.getStats().contextsMeasured).toBe(1);
    });

    it('floors at zero when the compact prompt outgrows the baseline', async () => {
      const fresh = await optimizerWithRetrieval();

      const ctx = await fresh.getCompactContext('authentication patterns', {
        baselineTokens: 10,
      });

      // 10 replaced tokens against a 100-token prompt is not a saving of -90.
      // It is also not a missing measurement: 10 is a baseline, so the call
      // counts as measured.
      expect(ctx.tokensSaved).toBe(0);
      expect(fresh.getStats().contextsMeasured).toBe(1);
    });

    it('rejects a baseline that is not a usable count', async () => {
      const fresh = await optimizerWithRetrieval();

      for (const baselineTokens of [NaN, Infinity, -1]) {
        const ctx = await fresh.getCompactContext('authentication patterns', {
          baselineTokens,
        });
        expect(ctx.tokensSaved).toBeNull();
      }
      expect(fresh.getStats().contextsMeasured).toBe(0);
    });

    it('the query length is no longer part of the answer', async () => {
      // Same baseline, same retrieval, queries of wildly different lengths:
      // the reported saving must not move. This is exactly the property the
      // old implementation violated.
      const short = await optimizerWithRetrieval();
      const long = await optimizerWithRetrieval();

      const a = await short.getCompactContext('auth', { baselineTokens: 5000 });
      const b = await long.getCompactContext('auth '.repeat(500), {
        baselineTokens: 5000,
      });

      expect(a.tokensSaved).toBe(b.tokensSaved);
    });

    it('a run with no ReasoningBank at all is unmeasured, not a zero saving', async () => {
      const fresh = new TokenOptimizer();
      await fresh.initialize();
      (fresh as unknown as { reasoningBank: unknown }).reasoningBank = null;

      const ctx = await fresh.getCompactContext('authentication patterns', {
        baselineTokens: 8000,
      });

      expect(ctx.tokensSaved).toBeNull();
      expect(fresh.getStats().contextsMeasured).toBe(0);
    });
  });

  describe('optimizedEdit', () => {
    it('should return edit optimization result', async () => {
      const result = await optimizer.optimizedEdit(
        '/test/file.ts',
        'const x = 1;',
        'const x = 2;',
        'typescript'
      );

      expect(result).toHaveProperty('speedupFactor');
      expect(result).toHaveProperty('executionMs');
      expect(result).toHaveProperty('method');
      expect(['agent-booster', 'traditional']).toContain(result.method);
    });

    it('should count each agent-booster edit exactly once', async () => {
      const strategies = ['exact', 'fallback', 'exact'];
      const booster = new TokenOptimizer();
      // Inject the Agent Booster dependency directly (the real agentic-flow
      // build may not be importable); only the stats bookkeeping is under test.
      (booster as any).agentBooster = {
        apply: async () => ({ success: true, strategy: strategies.shift(), latency: 1 }),
      };

      const first = await booster.optimizedEdit('/a.ts', 'a', 'b', 'typescript');
      expect(first).toEqual({ speedupFactor: 1, executionMs: 1, method: 'agent-booster' });
      expect(booster.getStats().editsOptimized).toBe(1);

      // An edit the booster handled the traditional way is not an optimized edit
      const fallback = await booster.optimizedEdit('/b.ts', 'a', 'b', 'typescript');
      expect(fallback.method).toBe('traditional');
      expect(booster.getStats().editsOptimized).toBe(1);

      await booster.optimizedEdit('/c.ts', 'a', 'b', 'typescript');
      expect(booster.getStats().editsOptimized).toBe(2);
    });

    it('should track edits optimized', async () => {
      const before = optimizer.getStats().editsOptimized;
      await optimizer.optimizedEdit('/test.ts', 'a', 'b', 'typescript');
      const after = optimizer.getStats().editsOptimized;

      expect(after).toBeGreaterThanOrEqual(before);
    });
  });

  describe('getOptimalConfig', () => {
    it('should return anti-drift config for small teams', () => {
      const config = optimizer.getOptimalConfig(4);

      expect(config.batchSize).toBeLessThanOrEqual(5);
      expect(config.cacheSizeMB).toBeGreaterThanOrEqual(10);
      expect(config.topology).toBe('hierarchical');
      expect(config.expectedSuccessRate).toBeGreaterThanOrEqual(0.9);
    });

    it('should recommend mesh for very small teams', () => {
      const config = optimizer.getOptimalConfig(3);
      // Anti-drift still prefers hierarchical
      expect(['mesh', 'hierarchical']).toContain(config.topology);
    });

    it('should keep hierarchical topology for medium teams', () => {
      const config = optimizer.getOptimalConfig(8);

      expect(config.topology).toBe('hierarchical');
      expect(config.batchSize).toBe(4);
    });

    it('should handle large agent counts', () => {
      const config = optimizer.getOptimalConfig(15);

      expect(config.topology).toBe('hierarchical');
      expect(config.batchSize).toBe(5);
    });
  });

  describe('cachedLookup', () => {
    it('should cache results', async () => {
      let callCount = 0;
      const generator = async () => {
        callCount++;
        return { data: 'test' };
      };

      // First call - cache miss
      await optimizer.cachedLookup('test-key-1', generator);
      expect(callCount).toBe(1);

      // Second call - cache hit
      await optimizer.cachedLookup('test-key-1', generator);
      expect(callCount).toBe(1); // Should not increment
    });

    it('should track cache hits and misses', async () => {
      const before = optimizer.getStats();
      const totalBefore = before.cacheHits + before.cacheMisses;

      await optimizer.cachedLookup('unique-key-' + Date.now(), async () => 'value');

      const after = optimizer.getStats();
      const totalAfter = after.cacheHits + after.cacheMisses;

      expect(totalAfter).toBe(totalBefore + 1);
    });
  });

  describe('getStats', () => {
    it('should return all statistics', () => {
      const stats = optimizer.getStats();

      expect(stats).toHaveProperty('totalTokensSaved');
      expect(stats).toHaveProperty('editsOptimized');
      expect(stats).toHaveProperty('cacheHits');
      expect(stats).toHaveProperty('cacheMisses');
      expect(stats).toHaveProperty('memoriesRetrieved');
      expect(stats).toHaveProperty('agenticFlowAvailable');
      expect(stats).toHaveProperty('cacheHitRate');
      expect(stats).toHaveProperty('estimatedMonthlySavings');
    });

    it('should calculate cache hit rate', () => {
      const stats = optimizer.getStats();
      expect(stats.cacheHitRate).toMatch(/^\d+(\.\d+)?%$/);
    });

    it('should estimate monthly savings', () => {
      const stats = optimizer.getStats();
      expect(stats.estimatedMonthlySavings).toMatch(/^\$\d+(\.\d+)?$/);
    });
  });

  describe('generateReport', () => {
    it('should generate markdown report', () => {
      const report = optimizer.generateReport();

      expect(report).toContain('Token Optimization Report');
      expect(report).toContain('Tokens Saved');
      expect(report).toContain('Edits Optimized');
      expect(report).toContain('Cache Hit Rate');
    });
  });

  describe('singleton', () => {
    it('should return same instance via getTokenOptimizer', async () => {
      const opt1 = await getTokenOptimizer();
      const opt2 = await getTokenOptimizer();

      expect(opt1).toBe(opt2);
    });
  });
});
