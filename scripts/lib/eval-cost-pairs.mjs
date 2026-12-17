/**
 * The cost side of scripts/eval-learning-loop.mjs: what one `claude -p` run cost, and which eval tasks
 * may enter the cost comparison. Pure, so it is tested without a model or the built CLI.
 *
 * A run with no cost is unknown, not free. Scoring it as $0 makes a crash the cheapest run possible, so
 * a task is compared only when both arms have a measured cost; every other task is counted and reported.
 */

/**
 * Cost and turns from a run's `--output-format json` text. `unpriced` is null for a measured cost, else why
 * there is none; `cost` is then 0 so the arm totals still add up. A zero is not a measurement either: a run
 * that reached the model cost something, so $0 means it stopped before that.
 */
export function readRun(stdout, timedOut) {
  let j;
  try {
    j = JSON.parse(stdout);
  } catch {
    return { cost: 0, turns: null, unpriced: timedOut ? 'timeout' : 'no result' };
  }
  const turns = Number.isFinite(j?.num_turns) ? j.num_turns : null;
  const cost = j?.total_cost_usd;
  if (!Number.isFinite(cost) || cost < 0) return { cost: 0, turns, unpriced: 'no cost field' };
  return { cost, turns, unpriced: cost === 0 ? 'zero cost' : null };
}

/** Why a report row has no measured cost, or null. Rows written before `unpriced` existed are judged on the cost alone. */
function unpricedReason(row) {
  if (!row) return 'no run';
  return row.unpriced ?? (row.cost > 0 ? null : 'no cost recorded');
}

/**
 * Off vs on, cost only. Tasks are paired by id first and dropped as whole pairs, so a missing run never
 * shifts the others. A failed run with a cost stays: the money was spent, and dropping failures would pick
 * tasks by their outcome. `verdict` is null with no priced pair, or when leaving pairs out took the rest below
 * the number that could clear the gate even if all agreed. A fully priced run is always judged, as a pilot is.
 */
export function costComparison(baseline, loop, gate, testIndex) {
  const byId = new Map(loop.rows.map(r => [r.id, r]));
  const outcomes = [];
  const excluded = [];
  const reasons = { [baseline.arm]: {}, [loop.arm]: {} };
  for (const b of baseline.rows) {
    const l = byId.get(b.id);
    const why = { [baseline.arm]: unpricedReason(b), [loop.arm]: unpricedReason(l) };
    if (Object.values(why).every(r => r === null)) {
      outcomes.push({ taskId: b.id, baselineScore: -b.cost, candidateScore: -l.cost });
      continue;
    }
    excluded.push({ taskId: b.id, ...why });
    for (const [arm, r] of Object.entries(why)) if (r) reasons[arm][r] = (reasons[arm][r] ?? 0) + 1;
  }
  const needed = gate.minInformativePairsToClear(testIndex);
  const tooFew = outcomes.length === 0 || (excluded.length > 0 && outcomes.length < needed);
  return {
    verdict: tooFew ? null : gate.sequentialEvidenceVerdict(outcomes, testIndex),
    pairs: { total: baseline.rows.length, priced: outcomes.length, needed, reasons, excluded },
  };
}

export function verdictLine(label, v) {
  return `${label}: e-value ${v.eValue.toFixed(2)} against ${v.threshold.toFixed(1)} (alpha ${v.alphaAllocated.toFixed(4)}), ${v.informativePairs}/${v.totalPairs} informative pairs: ${v.significant ? 'significant' : 'not significant'}`;
}

/** The lines printed for the cost comparison; with every run priced, the verdict line alone. */
export function costLines(label, { verdict, pairs }) {
  const lines = [verdict ? verdictLine(label, verdict) : `${label}: not enough data, ${pairs.priced}/${pairs.total} pairs have a cost in both arms and a verdict needs at least ${pairs.needed}`];
  if (pairs.excluded.length === 0) return lines;
  const lost = Object.entries(pairs.reasons).map(([arm, by]) => ({ arm, n: Object.values(by).reduce((a, n) => a + n, 0), by }));
  lines.push(`cost pairs left out: ${pairs.excluded.length}/${pairs.total}; runs without a cost: ${lost.map(({ arm, n, by }) => `${arm} ${n}${n ? ` (${Object.entries(by).map(([r, c]) => `${c} ${r}`).join(', ')})` : ''}`).join(', ')}`);
  const oneSided = pairs.excluded.filter(e => lost.some(({ arm }) => e[arm] === null)).length;
  if (oneSided > 0) lines.push(`warning: ${oneSided} of them lost the cost in one arm only, so the cost comparison may be biased: they may be the expensive ones`);
  return lines;
}
