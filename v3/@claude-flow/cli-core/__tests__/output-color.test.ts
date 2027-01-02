/**
 * FORCE_COLOR handling in OutputFormatter auto-detection (#5436).
 *
 * Node's convention treats FORCE_COLOR=0 as disabling color, which CI and
 * test harnesses rely on to keep stdout free of ANSI sequences. The previous
 * check returned true whenever FORCE_COLOR was defined, so FORCE_COLOR=0
 * still emitted escape codes on non-TTY stdout.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { OutputFormatter } from '../src/output.js';

const SAVED = { ...process.env };

describe('OutputFormatter FORCE_COLOR detection', () => {
  beforeEach(() => {
    delete process.env.NO_COLOR;
    delete process.env.FORCE_COLOR;
  });

  afterEach(() => {
    process.env = { ...SAVED };
  });

  it('disables color when FORCE_COLOR=0', () => {
    process.env.FORCE_COLOR = '0';
    const out = new OutputFormatter();
    expect(out.isColorEnabled()).toBe(false);
    expect(out.success('ok')).toBe('ok');
  });

  it('forces color when FORCE_COLOR=1', () => {
    process.env.FORCE_COLOR = '1';
    const out = new OutputFormatter();
    expect(out.isColorEnabled()).toBe(true);
    expect(out.success('ok')).toContain('\x1b[');
  });

  it('lets an explicit color option override FORCE_COLOR', () => {
    process.env.FORCE_COLOR = '0';
    expect(new OutputFormatter({ color: true }).isColorEnabled()).toBe(true);

    process.env.FORCE_COLOR = '1';
    expect(new OutputFormatter({ color: false }).isColorEnabled()).toBe(false);
  });

  it('keeps NO_COLOR precedence over FORCE_COLOR', () => {
    process.env.NO_COLOR = '1';
    process.env.FORCE_COLOR = '1';
    expect(new OutputFormatter().isColorEnabled()).toBe(false);
  });
});
