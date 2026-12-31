/**
 * #5470 — `hooks post-edit -s false` exited 1 even when the negative edit
 * outcome was recorded, because the command keyed its exit status off the
 * edit outcome (`result.success`) instead of the recording receipts.
 *
 * The exit status must describe the invocation: 0 only when recording is
 * confirmed (`recorded` and `feedback.recorded`, no error), whatever the
 * edit outcome; 1 for validation errors and unconfirmed recording,
 * including a genuine recorder failure / unavailable feedback. Both output
 * modes share the predicate, so both are pinned here.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  call: vi.fn(),
  printError: vi.fn(),
  printSuccess: vi.fn(),
  printJson: vi.fn(),
}));

vi.mock('../src/mcp-client.js', () => ({
  callMCPTool: mocks.call,
  MCPClientError: class extends Error {},
}));
vi.mock('../src/output.js', () => ({
  output: new Proxy(
    {},
    {
      get: (_target, prop) => {
        if (prop === 'printError') return mocks.printError;
        if (prop === 'printSuccess') return mocks.printSuccess;
        if (prop === 'printJson') return mocks.printJson;
        if (prop === 'createSpinner') {
          return () => ({ start() {}, succeed() {}, fail() {}, stop() {} });
        }
        return (value: unknown) => value;
      },
    },
  ),
}));

import { hooksCommand } from '../src/commands/hooks.js';

const postEdit = hooksCommand.subcommands!.find((c) => c.name === 'post-edit')!;

const run = (success: boolean, format?: string) =>
  postEdit.action!({
    args: [],
    flags: { file: 'src/utils.ts', success, ...(format ? { format } : {}) },
  } as any);

const recordedResult = (success: boolean) => ({
  filePath: 'src/utils.ts',
  success,
  recorded: true,
  feedback: { recorded: true, controller: 'bridge-store', updates: 1 },
});

beforeEach(() => {
  mocks.call.mockReset();
  mocks.printError.mockReset();
  mocks.printSuccess.mockReset();
  mocks.printJson.mockReset();
});

describe.each([
  { mode: 'json', format: 'json' },
  { mode: 'text', format: undefined },
])('hooks post-edit exit status (#5470, $mode mode)', ({ format }) => {
  it('exits 0 for a recorded negative edit outcome', async () => {
    mocks.call.mockResolvedValue(recordedResult(false));

    const result = await run(false, format);

    expect(result.success).toBe(true);
    expect(result.exitCode ?? 0).toBe(0);
    expect(mocks.printError).not.toHaveBeenCalled();
    if (format === 'json') {
      // The negative edit outcome itself stays intact in the payload.
      expect(result.data).toMatchObject({ success: false, recorded: true });
      expect(mocks.printJson).toHaveBeenCalledWith(
        expect.objectContaining({ success: false, recorded: true }),
      );
    } else {
      expect(mocks.printSuccess).toHaveBeenCalledWith(
        expect.stringContaining('Outcome recorded'),
      );
    }
  });

  it('exits 0 for a recorded positive edit outcome', async () => {
    mocks.call.mockResolvedValue(recordedResult(true));

    const result = await run(true, format);

    expect(result.success).toBe(true);
    expect(result.exitCode ?? 0).toBe(0);
    expect(mocks.printError).not.toHaveBeenCalled();
  });

  it('exits 1 on a validation error, keeping the real message', async () => {
    mocks.call.mockResolvedValue({
      success: false,
      error: 'filePath must be a relative path',
    });

    const result = await run(false, format);

    expect(result.success).toBe(false);
    expect(result.exitCode).toBe(1);
    if (format !== 'json') {
      expect(mocks.printError).toHaveBeenCalledWith(
        expect.stringContaining('filePath must be a relative path'),
      );
      expect(mocks.printSuccess).not.toHaveBeenCalled();
    }
  });

  it('exits 1 when the recorder fails to confirm feedback', async () => {
    mocks.call.mockResolvedValue({
      filePath: 'src/utils.ts',
      success: false,
      recorded: true,
      feedback: { recorded: false, controller: 'unavailable', updates: 0 },
    });

    const result = await run(false, format);

    expect(result.success).toBe(false);
    expect(result.exitCode).toBe(1);
    if (format !== 'json') {
      expect(mocks.printError).toHaveBeenCalledWith(
        expect.stringContaining('recording was not confirmed'),
      );
      expect(mocks.printSuccess).not.toHaveBeenCalled();
    }
  });

  it('exits 1 when feedback evidence is missing entirely', async () => {
    mocks.call.mockResolvedValue({
      filePath: 'src/utils.ts',
      success: true,
      recorded: true,
    });

    const result = await run(true, format);

    expect(result.success).toBe(false);
    expect(result.exitCode).toBe(1);
  });

  it('exits 1 when an error rides along with recorded receipts', async () => {
    mocks.call.mockResolvedValue({
      ...recordedResult(false),
      error: 'feedback store rejected the write',
    });

    const result = await run(false, format);

    expect(result.success).toBe(false);
    expect(result.exitCode).toBe(1);
    if (format !== 'json') {
      expect(mocks.printError).toHaveBeenCalledWith(
        expect.stringContaining('feedback store rejected the write'),
      );
    }
  });
});
