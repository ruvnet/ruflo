import { expect, it } from 'vitest';
import { planTaskContext, type ContextTask } from '../src/task-context.js';

const task = (id: string, ...dependencies: string[]): ContextTask => ({ id, dependencies });

it('finishes independent branches before retaining another large output', () => {
  const result = planTaskContext([
    { ...task('a'), weight: 10 }, { ...task('b'), weight: 10 },
    task('A', 'a'), task('B', 'b'),
  ]);
  expect(result).toMatchObject({ peakWeight: 11, fifoPeakWeight: 21, strategy: 'depth' });
});

it('respects a better supplied order and keeps pinned results', () => {
  const result = planTaskContext([task('a'), task('A', 'a'), task('b'),
    { ...task('B', 'b'), retain: true }]);
  expect(result.strategy).toBe('input');
  expect(result.steps[3].release).toEqual(['b']);
});

it('validates the complete graph before returning a plan', () => {
  expect(planTaskContext([]).steps).toEqual([]);
  expect(() => planTaskContext([task('a'), task('a')])).toThrow(/duplicate/);
  expect(() => planTaskContext([task('b', 'missing')])).toThrow(/Unknown/);
  expect(() => planTaskContext([task('c'), task('a', 'b'), task('b', 'a')])).toThrow(/Cyclic/);
  for (const weight of [-1, 1.1, NaN, Infinity, Number.MAX_SAFE_INTEGER]) {
    expect(() => planTaskContext([{ ...task('a'), weight }, task('b')])).toThrow(RangeError);
  }
});

it('matches an independent future-use oracle on every forward graph of five tasks', () => {
  for (let mask = 0; mask < 1024; mask++) {
    let bits = mask;
    const tasks = Array.from({ length: 5 }, (_, i) => {
      const deps: string[] = [];
      for (let j = 0; j < i; j++, bits >>= 1) if (bits & 1) deps.push(String(j));
      return { id: String(i), dependencies: deps.concat(deps), weight: i, retain: i === 2 };
    }).reverse();
    const { steps, peakWeight, fifoPeakWeight } = planTaskContext(tasks);
    const live = new Set<string>();
    const future = new Map(tasks.map(t => [t.id, t]));
    let peak = 0;
    for (const { id, release } of steps) {
      const t = future.get(id)!;
      if (!t.dependencies.every(p => live.has(p))) throw new Error('Unavailable input');
      future.delete(id);
      live.add(id);
      peak = Math.max(peak, tasks.reduce((v, q) => v + (live.has(q.id) ? q.weight : 0), 0));
      const due = tasks.filter(q => live.has(q.id) && !q.retain &&
        ![...future.values()].some(f => f.dependencies.includes(q.id)));
      expect(release.sort()).toEqual(due.map(d => d.id).sort());
      for (const p of release) live.delete(p);
    }
    expect(future.size).toBe(0);
    expect(peakWeight).toBe(peak);
    expect(peakWeight).toBeLessThanOrEqual(fifoPeakWeight);
  }
});
