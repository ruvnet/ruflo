// @ts-check
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SANDBOX_BACKEND_METHODS,
  SandboxBackendError,
  assertSandboxBackend,
  inspectSandboxBackend,
  isSandboxExecutionBackend,
} from '../src/backend.mjs';

function completeBackend() {
  return {
    provider: 'fake',
    async create() {
      return { id: 'sandbox-1', provider: 'fake' };
    },
    async exec() {
      return { ok: true, stdout: '' };
    },
    async checkpoint() {
      return { id: 'ckpt-1', sandboxId: 'sandbox-1' };
    },
    async fork() {
      return { sandbox: { id: 'sandbox-2', provider: 'fake' }, parentId: 'sandbox-1' };
    },
    async sleep() {
      return { id: 'sandbox-1', provider: 'fake', status: 'sleeping' };
    },
    async wake() {
      return { id: 'sandbox-1', provider: 'fake', status: 'running' };
    },
    async destroy() {
      return { id: 'sandbox-1', provider: 'fake', status: 'destroyed' };
    },
  };
}

test('contract lists exactly the seven ADR-492 methods in order', () => {
  assert.deepEqual([...SANDBOX_BACKEND_METHODS], [
    'create',
    'exec',
    'checkpoint',
    'fork',
    'sleep',
    'wake',
    'destroy',
  ]);
  assert.equal(Object.isFrozen(SANDBOX_BACKEND_METHODS), true);
});

test('complete backend passes validation and returns the same object', () => {
  const backend = completeBackend();
  assert.equal(isSandboxExecutionBackend(backend), true);
  assert.deepEqual(inspectSandboxBackend(backend), { valid: true, missing: [], issues: [] });
  assert.equal(assertSandboxBackend(backend), backend);
});

test('missing methods and provider are reported without throwing from inspect', () => {
  const backend = completeBackend();
  delete backend.fork;
  backend.sleep = 'not-a-function';
  backend.provider = '   ';
  const report = inspectSandboxBackend(backend);
  assert.equal(report.valid, false);
  assert.deepEqual(report.missing, ['fork', 'sleep']);
  assert.deepEqual(report.issues, ['provider']);
  assert.equal(isSandboxExecutionBackend(backend), false);
});

test('assertSandboxBackend throws INVALID_BACKEND naming what is missing', () => {
  const backend = completeBackend();
  delete backend.checkpoint;
  backend.provider = '';
  assert.throws(
    () => assertSandboxBackend(backend),
    (error) => {
      assert.equal(error instanceof SandboxBackendError, true);
      assert.equal(error.name, 'SandboxBackendError');
      assert.equal(error.code, 'INVALID_BACKEND');
      assert.match(error.message, /provider \(non-empty string\)/);
      assert.match(error.message, /methods: checkpoint/);
      return true;
    },
  );
});

test('non-object values fail validation with all methods missing', () => {
  for (const value of [null, undefined, 'fake', 42, []]) {
    const report = inspectSandboxBackend(value);
    assert.equal(report.valid, false);
    assert.deepEqual(report.missing, [...SANDBOX_BACKEND_METHODS]);
    assert.deepEqual(report.issues, ['provider']);
  }
});

test('SandboxBackendError carries code, provider, and optional cause', () => {
  const cause = new Error('root cause');
  const error = new SandboxBackendError('UNSUPPORTED', 'not available', { cause, provider: 'fake' });
  assert.equal(error.name, 'SandboxBackendError');
  assert.equal(error.code, 'UNSUPPORTED');
  assert.equal(error.provider, 'fake');
  assert.equal(error.cause, cause);
  assert.equal(error.message, 'not available');
});
