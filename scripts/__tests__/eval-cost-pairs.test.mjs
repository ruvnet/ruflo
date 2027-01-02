import { describe, expect, it } from 'vitest';
import { costComparison, costLines, readRun } from '../lib/eval-cost-pairs.mjs';
import * as gate from '../../v3/@claude-flow/cli/src/services/flywheel-sequential-evidence.ts';

// Expected numbers are worked by hand from the gate's rule: a pair the loop wins multiplies the e-value by 1.5, a pair it
// loses by 0.5, a tie by 1. Test 1 needs 1 / (0.05 * 6 / pi^2) = 32.9, so 8 wins (1.5^8 = 25.6) fall short and 9 (38.4) clear it.
const LABEL = 'cost, off vs on (secondary sign check)';
const result = (cost, extra = {}) => JSON.stringify({ type: 'result', num_turns: 5, total_cost_usd: cost, ...extra });
const PRICED = readRun(result(0.02), false);
const TIMEOUT = readRun('', true);
const CRASH = readRun('', false);

/** An arm of `n` runs at $0.02; `runs` replaces some of them by index. */
const arm = (name, n, runs = {}) => ({
  arm: name,
  rows: Array.from({ length: n }, (_, i) => ({ id: `t${i + 1}`, passed: true, claudeOk: true, ...(runs[i] ?? PRICED) })),
});
const first = (k, run) => Object.fromEntries(Array.from({ length: k }, (_, i) => [i, run]));
const compare = (off, on, testIndex = 1) => costComparison(off, on, gate, testIndex);

describe('readRun', () => {
  it('reads a measured cost, also from a run that failed', () => {
    expect(readRun(result(0.0123), false)).toEqual({ cost: 0.0123, turns: 5, unpriced: null });
    expect(readRun(result(0.5, { is_error: true, subtype: 'error_max_turns' }), false).unpriced).toBeNull();
    // The result was written before the process hung: the cost is real.
    expect(readRun(result(0.5), true).unpriced).toBeNull();
  });

  it.each([
    ['a timeout', '', true, 'timeout'],
    ['a crash', '', false, 'no result'],
    ['cut-off JSON', '{"total_cost_usd":0.0', false, 'no result'],
    ['JSON that is not an object', 'null', false, 'no cost field'],
    ['no cost field', '{"num_turns":5}', false, 'no cost field'],
    ['a null cost', result(null), false, 'no cost field'],
    ['a negative cost', result(-1), false, 'no cost field'],
    ['a cost of zero', result(0), false, 'zero cost'],
  ])('says why there is no cost: %s', (_name, stdout, timedOut, unpriced) => {
    expect(readRun(stdout, timedOut)).toMatchObject({ cost: 0, unpriced });
  });
});

describe('costComparison', () => {
  it.each([['timeouts', TIMEOUT], ['crashes', CRASH], ['zero costs', readRun(result(0), false)]])('does not count 9 %s in the loop arm as 9 wins', (_name, run) => {
    const { verdict, pairs } = compare(arm('off', 30), arm('on', 30, first(9, run)));
    expect(verdict).toMatchObject({ eValue: 1, informativePairs: 0, totalPairs: 21, significant: false });
    expect(pairs).toMatchObject({ total: 30, priced: 21, reasons: { off: {}, on: { [run.unpriced]: 9 } } });
    expect(pairs.excluded[0]).toEqual({ taskId: 't1', off: null, on: run.unpriced });
  });

  it('does not let crashes in the baseline arm hide a real saving', () => {
    // 21 priced pairs, all cheaper with the loop: 1.5^21 = 4987.9. Counting the 9 crashes as $0 gives 4987.9 * 0.5^9 = 9.7.
    const cheaper = first(30, readRun(result(0.01), false));
    const { verdict } = compare(arm('off', 30, first(9, CRASH)), arm('on', 30, cheaper));
    expect(verdict.eValue).toBeCloseTo(4987.885, 3);
    expect(verdict).toMatchObject({ informativePairs: 21, significant: true });
  });

  it.each([
    [8, 25.62890625, false],
    [9, 38.443359375, true],
  ])('judges fully priced runs as before: %i wins of 30', (wins, eValue, significant) => {
    const off = arm('off', 30);
    const on = arm('on', 30, first(wins, readRun(result(0.01), false)));
    const { verdict, pairs } = compare(off, on);
    expect(verdict).toMatchObject({ eValue, significant, informativePairs: wins, totalPairs: 30 });
    const before = off.rows.map((b, i) => ({ taskId: b.id, baselineScore: -b.cost, candidateScore: -on.rows[i].cost }));
    expect(verdict).toEqual(gate.sequentialEvidenceVerdict(before, 1));
    expect(pairs.excluded).toEqual([]);
  });

  it('keeps a failed run that has a cost', () => {
    const failed = readRun(result(0.05, { is_error: true }), false);
    const on = arm('on', 30, first(9, { ...failed, passed: false, claudeOk: false }));
    // 9 losses: 0.5^9.
    expect(compare(arm('off', 30), on).verdict).toMatchObject({ eValue: 0.5 ** 9, informativePairs: 9, totalPairs: 30 });
  });

  it('keeps each task with its own partner when different tasks are missing in each arm', () => {
    // Cost rises with the task and is equal in both arms, so any shift by one task shows up as wins or losses.
    const rising = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [i, readRun(result((i + 1) / 100), false)]));
    const { verdict, pairs } = compare(arm('off', 12, { ...rising, 0: CRASH }), arm('on', 12, { ...rising, 11: TIMEOUT }));
    expect(verdict).toMatchObject({ eValue: 1, informativePairs: 0, totalPairs: 10 });
    expect(pairs.excluded).toEqual([
      { taskId: 't1', off: 'no result', on: null },
      { taskId: 't12', off: null, on: 'timeout' },
    ]);
  });

  it.each([
    [1, 9],
    [2, 13],
  ])('gives no verdict in test %i with fewer than %i priced pairs', (testIndex, needed) => {
    const at = lost => compare(arm('off', 30), arm('on', 30, first(lost, TIMEOUT)), testIndex);
    expect(at(30 - needed).verdict).not.toBeNull();
    expect(at(30 - needed + 1)).toMatchObject({ verdict: null, pairs: { priced: needed - 1, needed } });
    expect(at(30).verdict).toBeNull();
  });

  it('still judges a fully priced pilot that is too small for the gate, as before', () => {
    // 6 wins: 1.5^6 = 11.4, short of 32.9.
    const { verdict } = compare(arm('off', 6), arm('on', 6, first(6, readRun(result(0.01), false))));
    expect(verdict).toMatchObject({ eValue: 11.390625, informativePairs: 6, totalPairs: 6, significant: false });
    expect(compare(arm('off', 0), arm('on', 0)).verdict).toBeNull();
  });

  it('leaves out the zero-cost rows of reports written before the reason was stored', () => {
    const old = ({ unpriced, ...row }) => row;
    const off = arm('off', 30);
    const on = arm('on', 30, first(9, CRASH));
    const { verdict, pairs } = compare({ ...off, rows: off.rows.map(old) }, { ...on, rows: on.rows.map(old) });
    expect(verdict).toMatchObject({ eValue: 1, totalPairs: 21 });
    expect(pairs.reasons.on).toEqual({ 'no cost recorded': 9 });
  });
});

describe('costLines', () => {
  const lines = (off, on) => costLines(LABEL, compare(off, on));

  it('prints the verdict line alone, unchanged, when every run is priced', () => {
    expect(lines(arm('off', 30), arm('on', 30, first(9, readRun(result(0.01), false))))).toEqual([
      `${LABEL}: e-value 38.44 against 32.9 (alpha 0.0304), 9/30 informative pairs: significant`,
    ]);
  });

  it('prints what was left out, per arm with the reasons, and warns about tasks lost in one arm', () => {
    const on = arm('on', 30, { ...first(7, TIMEOUT), 7: CRASH, 8: CRASH });
    const [verdict, left, warning] = lines(arm('off', 30), on);
    expect(verdict).toContain('0/21 informative pairs: not significant');
    expect(left).toBe('cost pairs left out: 9/30; runs without a cost: off 0, on 9 (7 timeout, 2 no result)');
    expect(warning).toMatch(/^warning: 9 of them lost the cost in one arm only/);
  });

  it('warns by task, not by count', () => {
    // Both arms lose two runs. The same two tasks: nothing one-sided. Different tasks: four one-sided.
    expect(lines(arm('off', 30, first(2, CRASH)), arm('on', 30, first(2, TIMEOUT)))).toHaveLength(2);
    expect(lines(arm('off', 30, first(2, CRASH)), arm('on', 30, { 28: CRASH, 29: CRASH }))[2]).toContain('warning: 4 of them');
  });

  it('says "not enough data" in place of a verdict', () => {
    const out = lines(arm('off', 30), arm('on', 30, first(22, TIMEOUT))).join('\n');
    expect(out).toContain('not enough data, 8/30 pairs have a cost in both arms and a verdict needs at least 9');
    expect(out).not.toContain('significant');
  });
});
