// Node 24, no dependencies. Inputs are deterministic; one unit per task output.
import assert from 'node:assert/strict';
import { planTaskContext } from '../src/task-context.ts';

const count = 1024;
const make = (f) => Array.from({ length: count }, (_, i) => f(i));
const roots = make(i => ({ id: 'r' + i, dependencies: [] }));
const workloads = {
  pairs: [...roots, ...make(i => ({ id: 's' + i, dependencies: ['r' + i] }))],
  chain: make(i => ({ id: 'c' + i, dependencies: i ? ['c' + (i - 1)] : [] })),
  join: [...roots, { id: 'join', dependencies: roots.map(t => t.id) }],
};

// Emulate serial execution with one working set. Compare *every* output.
function replay(tasks, steps) {
  const index = new Map(tasks.map((t, i) => [t.id, i]));
  const live = new Map();
  const results = new Uint32Array(tasks.length);
  let peak = 0;
  for (const { id, release } of steps) {
    const i = index.get(id);
    let value = i + 1;
    for (const dep of tasks[i].dependencies) {
      if (!live.has(dep)) throw Error('Input was released too early');
      value = Math.imul(value, 31) ^ live.get(dep);
    }
    results[i] = value;
    live.set(id, value);
    peak = Math.max(peak, live.size);
    if (release) for (const resource of release) assert(live.delete(resource));
  }
  return { peak, results };
}

const rows = [];
for (const [name, tasks] of Object.entries(workloads)) {
  const plan = planTaskContext(tasks);
  const before = replay(tasks, tasks);
  const after = replay(tasks, plan.steps);
  assert.deepEqual(after.results, before.results);
  assert.equal(after.peak, plan.peakWeight);
  // These fixtures are in FIFO order. Independently compute last use for each.
  const end = new Map();
  for (const [i, t] of tasks.entries()) {
    end.set(t.id, i);
    for (const dep of t.dependencies) end.set(dep, i);
  }
  const fifo = tasks.map(t => ({ id: t.id, release: [] }));
  for (const [id, pos] of end) fifo[pos].release.push(id);
  assert.equal(replay(tasks, fifo).peak, plan.fifoPeakWeight);

  const run = {
    retainAll: () => replay(tasks, tasks),
    plan: () => planTaskContext(tasks),
    planAndReplay: () => replay(tasks, planTaskContext(tasks).steps),
  };
  const samples = { retainAll: [], plan: [], planAndReplay: [] };
  const names = Object.keys(run);
  for (let trial = -20; trial < 101; trial++) {
    names.push(names.shift());
    for (const key of names) {
      const start = performance.now();
      run[key]();
      const elapsed = performance.now() - start;
      if (trial >= 0) samples[key].push(elapsed);
    }
  }
  const mediansMs = Object.fromEntries(names.map(key => [key, samples[key].sort((a,b) => a-b)[50]]));
  rows.push({ name, tasks: tasks.length, retainAllPeak: before.peak, fifoPeak: plan.fifoPeakWeight,
    plannedPeak: after.peak, strategy: plan.strategy, mediansMs });
}
console.log(JSON.stringify({ node: process.version, os: process.platform, arch: process.arch,
  warmups: 20, trials: 101, unit: 'live task outputs', rows }, null, 2));
