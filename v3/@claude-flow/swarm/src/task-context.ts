/** A static DAG of serial, reorderable tasks within one swarm. */
export interface ContextTask {
  readonly id: string;
  readonly dependencies: readonly string[];
  /** Nonnegative safe integer, e.g. expected bytes or tokens. Defaults to one. */
  readonly weight?: number;
  /** Keep this output in working context after its last direct consumer. */
  readonly retain?: boolean;
}

export interface TaskContextPlan {
  /** Release applies to ephemeral context only, after successful completion. */
  steps: { id: string; release: string[] }[];
  /** Includes each new output alongside its inputs before releasing anything. */
  peakWeight: number;
  fifoPeakWeight: number;
  strategy: 'fifo' | 'input' | 'depth';
}

/**
 * Choose the lowest peak among FIFO, a valid supplied order, and a ready stack.
 * Each pass is O(V + E). No execution, context mutation or durable deletion.
 */
export function planTaskContext(tasks: readonly ContextTask[]): TaskContextPlan {
  const n = tasks.length;
  const ids = new Map<string, number>();
  const weights = new Float64Array(n);
  const consumers: number[][] = Array.from({ length: n }, () => []);
  const inputs: number[][] = [];
  const degree = new Uint32Array(n);
  const uses = new Uint32Array(n);
  let total = 0;
  for (let i = 0; i < n; i++) {
    const { id, weight = 1 } = tasks[i];
    if (!id || typeof id !== 'string' || ids.has(id)) throw new Error('Invalid or duplicate task id');
    if (!Number.isSafeInteger(weight) || weight < 0 || !Number.isSafeInteger(total += weight)) {
      throw new RangeError('Task weights and total must be nonnegative safe integers');
    }
    ids.set(id, i);
    weights[i] = weight;
  }

  // Every task must briefly coexist with its distinct direct inputs.
  let lowerBound = 0;
  let ordered = true;
  for (let i = 0; i < n; i++) {
    const deps = tasks[i].dependencies;
    if (!Array.isArray(deps)) throw new TypeError('Expected an array of dependencies');
    const parents: number[] = [];
    let required = weights[i];
    for (const id of deps) {
      const p = ids.get(id);
      if (p === undefined) throw new Error('Unknown dependency');
      // Consumers are appended in task order, so no auxiliary per-task Set.
      const list = consumers[p];
      if (list[list.length - 1] === i) continue;
      if (p >= i) ordered = false;
      list.push(i);
      parents.push(p);
      required += weights[p];
      uses[p]++;
    }
    lowerBound = Math.max(lowerBound, required);
    inputs.push(parents);
    degree[i] = parents.length;
  }

  const ready = new Uint32Array(n);
  const remaining = new Uint32Array(n);
  const refs = new Uint32Array(n);
  const best = new Uint32Array(n);
  const candidate = new Uint32Array(n);
  function score(strategy: TaskContextPlan['strategy'], limit: number): number {
    let top = 0;
    if (strategy !== 'input') {
      remaining.set(degree);
      for (let i = 0; i < n; i++) if (!degree[i]) ready[top++] = i;
    }
    refs.set(uses);
    let live = 0;
    let peak = 0;
    for (let i = 0; i < n; i++) {
      if (strategy === 'fifo' && i >= top) throw new Error('Cyclic task dependencies');
      const t = strategy === 'fifo' ? ready[i] : strategy === 'depth' ? ready[--top] : i;
      candidate[i] = t;
      live += weights[t];
      if (live > peak) {
        peak = live;
        // FIFO validates the DAG first. Ties keep the earlier candidate.
        if (peak >= limit) return peak;
      }
      for (const p of inputs[t]) if (--refs[p] === 0 && !tasks[p].retain) live -= weights[p];
      if (!uses[t] && !tasks[t].retain) live -= weights[t];
      if (strategy !== 'input') {
        for (const c of consumers[t]) if (--remaining[c] === 0) ready[top++] = c;
      }
    }
    return peak;
  }

  const fifoPeakWeight = score('fifo', Infinity);
  let peakWeight = fifoPeakWeight;
  let strategy: TaskContextPlan['strategy'] = 'fifo';
  best.set(candidate);
  for (const kind of ['input', 'depth'] as const) {
    if (peakWeight === lowerBound) break;
    if (kind === 'input' && !ordered) continue;
    const peak = score(kind, peakWeight);
    if (peak < peakWeight) {
      peakWeight = peak;
      strategy = kind;
      best.set(candidate);
    }
  }

  refs.set(uses);
  const steps: TaskContextPlan['steps'] = [];
  for (const t of best) {
    const release: string[] = [];
    for (const p of inputs[t]) if (--refs[p] === 0 && !tasks[p].retain) release.push(tasks[p].id);
    if (!uses[t] && !tasks[t].retain) release.push(tasks[t].id);
    steps.push({ id: tasks[t].id, release });
  }
  return { steps, peakWeight, fifoPeakWeight, strategy };
}
