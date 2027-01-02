// @ts-check
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ChronoVMSandboxBackend,
  createChronoVMSandboxBackend,
} from '../src/chronovm.mjs';
import {
  SandboxBackendError,
  isSandboxExecutionBackend,
} from '../src/backend.mjs';

function createFakeClient(results = {}) {
  const calls = {
    sandbox: [],
    exec: [],
    turn: [],
    fork: [],
    sleep: [],
    wake: [],
    delete: [],
    attach: [],
  };
  const client = {
    edge: {
      async sandbox(vmId, options) {
        calls.sandbox.push({ vmId, options });
        if (results.sandbox) return results.sandbox;
        return {
          vmId: vmId ?? 'vm-default',
          template: options.template ?? 'coding-agent',
          merkleRoot: '0xmerkle',
          forkMs: 12,
          turn: 0,
        };
      },
      async exec(id, payload) {
        calls.exec.push({ id, payload });
        if (results.exec) return results.exec;
        return {
          ok: true,
          vmId: id,
          stdout: 'hello\n',
          daemon: { stdout: 'hello\n', exit_code: 0, elapsed_ms: 5 },
        };
      },
      async sleep(id) {
        calls.sleep.push(id);
        if (results.sleep) return results.sleep;
        return {
          ok: true,
          vmId: id,
          status: 'sleeping',
          sleepCkptId: 'sleep-ckpt',
          merkleRoot: '0xsleep',
          sleepMs: 7,
          idleComputeCostUsdPerHr: 0,
          derivableWakeUrlTemplate: 'https://example.test/wake',
        };
      },
      async wake(id) {
        calls.wake.push(id);
        if (results.wake) return results.wake;
        return {
          ok: true,
          vmId: id,
          status: 'running',
          wokenFromCkpt: 'sleep-ckpt',
          wakeMs: 9,
          wakeFeeUsd: 0,
        };
      },
      async deleteSandbox(id) {
        calls.delete.push(id);
        if (results.destroy) return results.destroy;
        return { ok: true, status: 'deleted' };
      },
    },
    sandboxes: {
      attach(id) {
        calls.attach.push(id);
        return {
          async turn_(options) {
            calls.turn.push({ id, options });
            if (results.turn) return results.turn;
            return {
              ok: true,
              vmId: id,
              turn: 3,
              ckptId: 'ckpt-3',
              merkleRoot: '0xroot',
              wallMs: 4,
            };
          },
        };
      },
    },
    vms: {
      async fork(id, branch, budgetPct) {
        calls.fork.push({ id, branch, budgetPct });
        if (results.fork) return results.fork;
        return {
          vm_id: 'vm-child',
          branch,
          status: 'running',
          template: 'coding-agent',
          merkle_root: '0xchild',
        };
      },
    },
  };
  return { client, calls };
}

function makeBackend(results = {}) {
  const { client, calls } = createFakeClient(results);
  const backend = createChronoVMSandboxBackend({ client });
  return { backend, calls };
}

test('adapter satisfies the backend contract and reports provider chronovm', () => {
  const backend = new ChronoVMSandboxBackend({ client: createFakeClient().client });
  assert.equal(backend.provider, 'chronovm');
  assert.equal(isSandboxExecutionBackend(backend), true);
});

test('create maps name, template, vcpus, memoryMiB and returns a handle', async () => {
  const { backend, calls } = makeBackend();
  const handle = await backend.create({
    name: 'agent-1',
    template: 'coding-agent',
    vcpus: 2,
    memoryMiB: 512,
  });
  assert.deepEqual(calls.sandbox, [
    {
      vmId: 'agent-1',
      options: { template: 'coding-agent', vcpus: 2, memMib: 512 },
    },
  ]);
  assert.deepEqual(handle, {
    id: 'agent-1',
    provider: 'chronovm',
    template: 'coding-agent',
    status: 'running',
    metadata: { merkleRoot: '0xmerkle', forkMs: 12, turn: 0 },
  });
});

test('create works with no options and rejects a response without vmId', async () => {
  const { backend, calls } = makeBackend();
  const handle = await backend.create();
  assert.deepEqual(calls.sandbox, [{ vmId: undefined, options: {} }]);
  assert.equal(handle.id, 'vm-default');

  const missing = makeBackend({ sandbox: { template: 'coding-agent' } });
  await assert.rejects(
    () => missing.backend.create(),
    (error) => error instanceof SandboxBackendError && error.code === 'CHRONOVM_CREATE_FAILED',
  );
});

test('lazy SDK loading constructs ChronoVMClient with options', async () => {
  /** @type {any} */
  let constructedWith;
  const backend = new ChronoVMSandboxBackend({
    clientOptions: { edgeApiKey: 'test-key', baseUrl: 'https://example.test' },
    importSdk: async () => ({
      ChronoVMClient: class {
        constructor(options) {
          constructedWith = options;
          this.edge = {
            async sandbox() {
              return { vmId: 'lazy-vm', template: 'coding-agent' };
            },
          };
        }
      },
    }),
  });
  const handle = await backend.create({ template: 'coding-agent' });
  assert.deepEqual(constructedWith, {
    edgeApiKey: 'test-key',
    baseUrl: 'https://example.test',
  });
  assert.equal(handle.id, 'lazy-vm');
});

test('missing SDK produces a clear CHRONOVM_SDK_MISSING error', async () => {
  const backend = new ChronoVMSandboxBackend({
    importSdk: async () => {
      throw new Error('Cannot find package chronovm');
    },
  });
  await assert.rejects(
    () => backend.create(),
    (error) => {
      assert.equal(error instanceof SandboxBackendError, true);
      assert.equal(error.code, 'CHRONOVM_SDK_MISSING');
      assert.equal(error.provider, 'chronovm');
      assert.match(error.message, /Install the optional `chronovm` package/);
      assert.match(String(error.cause), /Cannot find package chronovm/);
      return true;
    },
  );
});

test('invalid SDK export is rejected', async () => {
  const backend = new ChronoVMSandboxBackend({ importSdk: async () => ({}) });
  await assert.rejects(
    () => backend.create(),
    (error) => error instanceof SandboxBackendError && error.code === 'CHRONOVM_SDK_INVALID',
  );
});

test('exec maps request and reports stdout, stderr, exitCode, and daemon metadata', async () => {
  const { backend, calls } = makeBackend({
    exec: {
      ok: true,
      vmId: 'vm-1',
      stdout: '',
      daemon: {
        clean_stdout: 'clean\n',
        stderr: 'warn\n',
        exit_code: 2,
        elapsed_ms: 15,
      },
    },
  });
  const result = await backend.exec('vm-1', {
    command: 'echo hi',
    idempotencyKey: 'idem-1',
    timeoutSeconds: 30,
  });
  assert.deepEqual(calls.exec, [
    {
      id: 'vm-1',
      payload: { cmd: 'echo hi', idempotencyKey: 'idem-1', timeoutSecs: 30 },
    },
  ]);
  assert.equal(result.ok, true);
  assert.equal(result.stdout, 'clean\n');
  assert.equal(result.stderr, 'warn\n');
  assert.equal(result.exitCode, 2);
  assert.deepEqual(result.metadata, {
    vmId: 'vm-1',
    daemon: { clean_stdout: 'clean\n', stderr: 'warn\n', exit_code: 2, elapsed_ms: 15 },
  });
});

test('exec leaves unreported stderr and exitCode absent', async () => {
  const { backend } = makeBackend({
    exec: { ok: false, vmId: 'vm-1', stdout: 'partial', daemon: { stdout: 'partial' } },
  });
  const result = await backend.exec('vm-1', { command: 'false' });
  assert.equal(result.ok, false);
  assert.equal(result.stdout, 'partial');
  assert.equal('stderr' in result, false);
  assert.equal('exitCode' in result, false);
});

test('exec rejects malformed sandbox ids and requests before calling the provider', async () => {
  const { backend, calls } = makeBackend();
  await assert.rejects(
    () => backend.exec('  ', { command: 'true' }),
    (error) => error instanceof SandboxBackendError && error.code === 'INVALID_ARGUMENT',
  );
  await assert.rejects(
    () => backend.exec('vm-1', { command: 42 }),
    (error) => error instanceof SandboxBackendError && error.code === 'INVALID_ARGUMENT',
  );
  assert.deepEqual(calls.exec, []);
});

test('checkpoint attaches the sandbox and runs a checkpointed no-op turn', async () => {
  const { backend, calls } = makeBackend();
  const checkpoint = await backend.checkpoint('vm-1', { label: 'before-edit' });
  assert.deepEqual(calls.attach, ['vm-1']);
  assert.deepEqual(calls.turn, [
    { id: 'vm-1', options: { label: 'before-edit', cmd: 'true' } },
  ]);
  assert.deepEqual(checkpoint, {
    id: 'ckpt-3',
    sandboxId: 'vm-1',
    merkleRoot: '0xroot',
    turn: 3,
    metadata: { wallMs: 4 },
  });
});

test('checkpoint defaults its label and rejects failed or id-less checkpoints', async () => {
  const defaulted = makeBackend();
  await defaulted.backend.checkpoint('vm-1');
  assert.deepEqual(defaulted.calls.turn[0].options, { label: 'checkpoint', cmd: 'true' });

  const idless = makeBackend({ turn: { ok: true, turn: 1, ckptId: '' } });
  await assert.rejects(
    () => idless.backend.checkpoint('vm-1'),
    (error) => error instanceof SandboxBackendError && error.code === 'CHRONOVM_CHECKPOINT_FAILED',
  );

  const failed = makeBackend({
    turn: { ok: false, turn: 1, ckptId: 'ckpt-ignored' },
  });
  await assert.rejects(
    () => failed.backend.checkpoint('vm-1'),
    (error) => error instanceof SandboxBackendError && error.code === 'CHRONOVM_CHECKPOINT_FAILED',
  );
});

test('fork calls vms.fork with branch and budget percent and returns the child handle', async () => {
  const { backend, calls } = makeBackend();
  const forked = await backend.fork('vm-1', { branch: 'explore', budgetPercent: 35 });
  assert.deepEqual(calls.fork, [{ id: 'vm-1', branch: 'explore', budgetPct: 35 }]);
  assert.deepEqual(forked, {
    sandbox: {
      id: 'vm-child',
      provider: 'chronovm',
      template: 'coding-agent',
      status: 'running',
      metadata: {
        parentId: 'vm-1',
        branch: 'explore',
        merkleRoot: '0xchild',
      },
    },
    parentId: 'vm-1',
    branch: 'explore',
  });
});

test('fork defaults to main/50, rejects checkpoint-addressed forks, and rejects missing vm_id', async () => {
  const defaulted = makeBackend();
  await defaulted.backend.fork('vm-1');
  assert.deepEqual(defaulted.calls.fork, [{ id: 'vm-1', branch: 'main', budgetPct: 50 }]);

  const unsupported = makeBackend();
  await assert.rejects(
    () => unsupported.backend.fork('vm-1', { checkpointId: 'ckpt-3' }),
    (error) => {
      assert.equal(error instanceof SandboxBackendError, true);
      assert.equal(error.code, 'UNSUPPORTED');
      assert.equal(error.provider, 'chronovm');
      assert.match(error.message, /checkpoint-addressed fork is not exposed/);
      return true;
    },
  );
  assert.deepEqual(unsupported.calls.fork, []);

  const missing = makeBackend({ fork: { branch: 'main' } });
  await assert.rejects(
    () => missing.backend.fork('vm-1'),
    (error) => error instanceof SandboxBackendError && error.code === 'CHRONOVM_FORK_FAILED',
  );
});

test('sleep and wake map provider statuses and metadata', async () => {
  const { backend, calls } = makeBackend();
  const slept = await backend.sleep('vm-1');
  assert.deepEqual(calls.sleep, ['vm-1']);
  assert.deepEqual(slept, {
    id: 'vm-1',
    provider: 'chronovm',
    status: 'sleeping',
    metadata: {
      sleepCkptId: 'sleep-ckpt',
      merkleRoot: '0xsleep',
      sleepMs: 7,
      idleComputeCostUsdPerHr: 0,
      derivableWakeUrlTemplate: 'https://example.test/wake',
    },
  });

  const woke = await backend.wake('vm-1');
  assert.deepEqual(calls.wake, ['vm-1']);
  assert.deepEqual(woke, {
    id: 'vm-1',
    provider: 'chronovm',
    status: 'running',
    metadata: { wokenFromCkpt: 'sleep-ckpt', wakeMs: 9, wakeFeeUsd: 0 },
  });
});

test('sleep and wake use neutral fallback statuses when provider omits status', async () => {
  const slept = makeBackend({ sleep: { ok: true, vmId: 'vm-1' } });
  assert.equal((await slept.backend.sleep('vm-1')).status, 'sleeping');

  const woke = makeBackend({ wake: { ok: true, vmId: 'vm-1' } });
  assert.equal((await woke.backend.wake('vm-1')).status, 'running');
});

test('destroy calls deleteSandbox and surfaces status or failure', async () => {
  const { backend, calls } = makeBackend();
  const destroyed = await backend.destroy('vm-1');
  assert.deepEqual(calls.delete, ['vm-1']);
  assert.deepEqual(destroyed, { id: 'vm-1', provider: 'chronovm', status: 'deleted' });

  const fallback = makeBackend({ destroy: { ok: true } });
  assert.equal((await fallback.backend.destroy('vm-1')).status, 'destroyed');

  const failed = makeBackend({ destroy: { ok: false } });
  await assert.rejects(
    () => failed.backend.destroy('vm-1'),
    (error) => error instanceof SandboxBackendError && error.code === 'CHRONOVM_DESTROY_FAILED',
  );
});

test('adapter rejects clients with incompatible shapes before use', async () => {
  const backend = new ChronoVMSandboxBackend({ client: {} });
  await assert.rejects(
    () => backend.create(),
    (error) => error instanceof SandboxBackendError && error.code === 'CHRONOVM_CLIENT_INVALID',
  );
});
