import { describe, expect, it } from 'vitest';
import { parseSimpleYaml } from '../src/commands/start.js';

describe('parseSimpleYaml inline comments (#5393)', () => {
  it('strips a trailing comment after a numeric scalar', () => {
    const cfg = parseSimpleYaml('mcp:\n  autoStart: true\n  port: 4100 # local MCP port\n');
    expect((cfg.mcp as Record<string, unknown>).port).toBe(4100);
  });

  it('strips a trailing comment after a bare string scalar', () => {
    const cfg = parseSimpleYaml('topology: mesh # preferred\n');
    expect(cfg.topology).toBe('mesh');
  });

  it('strips a trailing comment after a boolean scalar', () => {
    const cfg = parseSimpleYaml('enabled: false # disabled for now\n');
    expect(cfg.enabled).toBe(false);
  });

  it('treats a whole-line comment value as empty, same as no value', () => {
    const cfg = parseSimpleYaml('notes: # nothing yet\n');
    expect(cfg.notes).toEqual({});
  });

  it('does not treat a "#" with no preceding whitespace as a comment', () => {
    const cfg = parseSimpleYaml('tag: a#b\n');
    expect(cfg.tag).toBe('a#b');
  });

  it('keeps "#" inside a double-quoted scalar', () => {
    const cfg = parseSimpleYaml('label: "x # y"\n');
    expect(cfg.label).toBe('x # y');
  });

  it('keeps "#" inside a single-quoted scalar', () => {
    const cfg = parseSimpleYaml("label: 'x # y'\n");
    expect(cfg.label).toBe("'x # y'"); // single-quote unwrapping isn't implemented; only the comment-stripping bug is in scope here
  });

  it('still parses a value with no comment at all', () => {
    const cfg = parseSimpleYaml('port: 4100\n');
    expect(cfg.port).toBe(4100);
  });
});
