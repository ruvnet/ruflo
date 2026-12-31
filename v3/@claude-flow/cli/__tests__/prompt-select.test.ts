import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { select } from '../src/prompt.js';

const UP = '\x1b[A';
const DOWN = '\x1b[B';
const HEADER = ['? Pick one', '  (Use arrow keys to navigate, enter to select)'];

let stdin: PassThrough;
let written: string;

beforeEach(() => {
  stdin = new PassThrough();
  written = '';
  vi.spyOn(process, 'stdin', 'get').mockReturnValue(stdin as unknown as typeof process.stdin);
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    written += String(chunk);
    return true;
  });
});
afterEach(() => {
  vi.restoreAllMocks();
});

const press = (key: string, times = 1) => {
  for (let i = 0; i < times; i++) stdin.emit('data', Buffer.from(key));
};

/** Replays the output like a terminal and returns the non-empty lines. */
function screen(): string[] {
  const lines = [''];
  let row = 0;
  let column = 0;
  for (const [token, up] of written.matchAll(/\x1b\[(\d+)A|\x1b\[J|\x1b\[[\d;]*m|[^\x1b]/g)) {
    if (up) {
      row = Math.max(0, row - Number(up));
    } else if (token === '\x1b[J') {
      lines[row] = lines[row].slice(0, column);
      lines.length = row + 1;
    } else if (token === '\n') {
      row++;
      column = 0;
      lines[row] ??= '';
    } else if (!token.startsWith('\x1b')) {
      lines[row] = lines[row].slice(0, column) + token + lines[row].slice(column + 1);
      column++;
    }
  }
  return lines.filter(Boolean);
}

/** The lines expected for options `from`..`to` with `current` selected. */
const page = (from: number, to: number, current: number) => [
  ...HEADER,
  ...Array.from({ length: to - from + 1 }, (_, i) => `  ${from + i === current ? '>' : ' '} ${label(from + i)}`),
];
// Labels get shorter, so leftovers of a longer line would show up.
const label = (n: number) => `Option ${n} ${'.'.repeat(20 - n)}`;
const options = (count: number) => Array.from({ length: count }, (_, i) => ({ value: i + 1, label: label(i + 1) }));

describe('select prompt', () => {
  it('scrolls to options after the first page', async () => {
    const answer = select({ message: 'Pick one', options: options(15) });
    expect(screen()).toEqual(page(1, 10, 1));

    press(DOWN, 11);
    expect(screen()).toEqual(page(3, 12, 12));
    press(UP, 10);
    expect(screen()).toEqual(page(2, 11, 2));
    press(UP, 2);
    expect(screen()).toEqual(page(6, 15, 15));

    press('\r');
    await expect(answer).resolves.toBe(15);
  });

  it('redraws in place when moving back to the first option', async () => {
    const answer = select({ message: 'Pick one', options: options(3) });
    press(DOWN);
    press(UP);
    expect(screen()).toEqual(page(1, 3, 1));

    press('\r');
    await expect(answer).resolves.toBe(1);
  });

  it('keeps the question when the default is not the first option', async () => {
    const answer = select({ message: 'Pick one', options: options(4), default: 3 });
    expect(screen()).toEqual(page(1, 4, 3));

    press('\r');
    await expect(answer).resolves.toBe(3);
  });
});
