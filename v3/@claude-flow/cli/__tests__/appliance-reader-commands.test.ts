/**
 * `appliance inspect`, `verify` and `extract` were written against an
 * `RvfaReader` API that does not exist: they call `new RvfaReader(file)` and
 * then `parse()` / `verifyChecksums()` / `verifyFooter()` / `extractAll()`.
 * The real reader has a private constructor, a `fromFile()` factory,
 * `getHeader()`, `getSections()`, `extractSection(id)` and `verify()`.
 *
 * These tests exercise the real commands against a real minimal RVFA and a
 * tampered copy, including the extract path-containment guard.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RvfaWriter, RvfaReader } from '../src/appliance/rvfa-format.js';
import applianceCommand from '../src/commands/appliance.js';
import { CommandParser } from '../src/parser.js';
import type { CommandContext, CommandResult } from '../src/types.js';

interface Appliance {
  file: string;
  dir: string;
  sections: Record<string, Buffer>;
}

function makeAppliance(extraSections: Record<string, Buffer> = {}): Appliance {
  const dir = mkdtempSync(join(tmpdir(), 'rvfa-reader-'));
  const file = join(dir, 'test.rvf');
  const sections = {
    ruflo: Buffer.from("console.log('reader-ok')\n"),
    verify: Buffer.from("console.log('verify-ok')\n"),
    ...extraSections,
  };
  const writer = new RvfaWriter({
    name: 'reader-test',
    profile: 'cloud',
    boot: { entrypoint: 'node', args: [], env: {}, isolation: 'native' },
    models: { provider: 'ruvllm' },
  });
  for (const [id, data] of Object.entries(sections)) {
    writer.addSection(id, data, { compression: 'none' });
  }
  writeFileSync(file, writer.build());
  return { file, dir, sections };
}

async function run(argv: string[]): Promise<CommandResult> {
  const parser = new CommandParser({ allowUnknownFlags: true });
  parser.registerCommand(applianceCommand);
  const { flags } = parser.parse(['appliance', ...argv]);
  const sub = applianceCommand.subcommands!.find((c) => c.name === argv[0])!;
  return (await sub.action!({ args: [], flags, cwd: process.cwd(), interactive: false } as unknown as CommandContext))!;
}

function captureOutput(): { text: string; restore: () => void } {
  let out = '';
  const spies = [process.stdout, process.stderr].map((stream) =>
    vi.spyOn(stream, 'write').mockImplementation((chunk) => {
      out += String(chunk);
      return true;
    }),
  );
  return {
    get text() { return out; },
    restore: () => { for (const spy of spies) spy.mockRestore(); },
  };
}

async function runQuietly(argv: string[]): Promise<{ result: CommandResult; text: string }> {
  const cap = captureOutput();
  let result: CommandResult;
  try {
    result = await run(argv);
  } finally {
    cap.restore();
  }
  return { result: result!, text: cap.text };
}

describe('appliance inspect/verify/extract', () => {
  let ctx: Appliance;
  beforeEach(() => { ctx = makeAppliance(); });
  afterEach(() => { rmSync(ctx.dir, { recursive: true, force: true }); });

  it('inspect reads the real header and section list', async () => {
    const { result } = await runQuietly(['inspect', '-f', ctx.file, '--json']);
    expect(result.success).toBe(true);
    const data = result.data as { name: string; sections: Array<{ id: string }> };
    expect(data.name).toBe('reader-test');
    expect(data.sections.map((s) => s.id)).toEqual(expect.arrayContaining(['ruflo', 'verify']));
  });

  it('verify accepts an intact image and rejects a tampered section', async () => {
    const good = await runQuietly(['verify', '-f', ctx.file, '--quick']);
    expect(good.result).toMatchObject({ success: true, exitCode: 0 });
    expect(good.text).toContain('Section checksums');

    const reader = await RvfaReader.fromFile(ctx.file);
    const section = reader.getSections().find((s) => s.id === 'ruflo')!;
    const buf = readFileSync(ctx.file);
    buf[section.offset] ^= 0x01;
    writeFileSync(ctx.file, buf);

    const bad = await runQuietly(['verify', '-f', ctx.file, '--quick']);
    expect(bad.result).toMatchObject({ success: false, exitCode: 1 });
  });

  it('extract writes one requested section or all sections', async () => {
    const oneDir = join(ctx.dir, 'one');
    const one = await runQuietly(['extract', '-f', ctx.file, '-o', oneDir, '-s', 'ruflo']);
    expect(one.result.success).toBe(true);
    expect(readFileSync(join(oneDir, 'ruflo')).equals(ctx.sections.ruflo)).toBe(true);
    expect(existsSync(join(oneDir, 'verify'))).toBe(false);

    const allDir = join(ctx.dir, 'all');
    const all = await runQuietly(['extract', '-f', ctx.file, '-o', allDir]);
    expect(all.result.success).toBe(true);
    expect(readFileSync(join(allDir, 'ruflo')).equals(ctx.sections.ruflo)).toBe(true);
    expect(readFileSync(join(allDir, 'verify')).equals(ctx.sections.verify)).toBe(true);
  });

  it('extract refuses a section id that would escape the output directory', async () => {
    const malicious = makeAppliance({ '../escaped': Buffer.from('nope') });
    try {
      const outDir = join(malicious.dir, 'trav');
      const { result } = await runQuietly(['extract', '-f', malicious.file, '-o', outDir]);
      expect(result.success).toBe(false);
      expect(existsSync(join(malicious.dir, 'escaped'))).toBe(false);
    } finally {
      rmSync(malicious.dir, { recursive: true, force: true });
    }
  });
});
