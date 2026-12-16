/**
 * `.harness/mcp-policy.json` declares `defaultDeny: true`, but the enforcer
 * never read it: with RUFLO_MCP_ENFORCE_POLICY=1, every tool outside the
 * capability table ran, including tools that spawn processes, open network
 * connections or write caller-chosen files (session_export, memory_export,
 * metaharness_evolve, federation_bbs_serve, managed_agent_create, ...), and
 * made-up names. Fields such as `dangerousPatterns` were declared and ignored
 * without a word.
 *
 * Now `defaultDeny: true` refuses any tool the policy does not name in
 * `allowTools` and any capability whose flag is not explicitly `true`; the
 * traced tools are in the capability table; unenforced fields are reported.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  MCP_TOOL_CAPABILITY,
  checkCapabilityAllowed,
  evaluateToolCall,
  loadMcpPolicy,
  resetPolicyEnforcerState,
  unenforcedPolicyFields,
  type McpPolicy,
} from '../src/mcp-tools/policy-enforcer.js';

const allowed = (policy: McpPolicy, tool: string) => evaluateToolCall(policy, 's', tool).allowed;

beforeEach(() => resetPolicyEnforcerState());
afterEach(() => vi.restoreAllMocks());

describe('defaultDeny: true', () => {
  it('refuses a tool the policy does not name in allowTools', () => {
    for (const tool of ['memory_store', 'totally_unknown_tool']) {
      const result = evaluateToolCall({ defaultDeny: true }, 's', tool);
      expect(result.allowed, tool).toBe(false);
      expect(result.reason).toContain('allowTools');
    }
  });

  it('runs a tool named exactly or by a prefix ending in *', () => {
    const policy: McpPolicy = { defaultDeny: true, allowTools: ['memory_store', 'agentdb_*'] };
    expect(allowed(policy, 'memory_store')).toBe(true);
    expect(allowed(policy, 'agentdb_pattern-search')).toBe(true);
    expect(allowed(policy, 'memory_search')).toBe(false);
  });

  it('refuses a listed tool whose capability is not explicitly granted', () => {
    expect(allowed({ defaultDeny: true, allowTools: ['terminal_execute'] }, 'terminal_execute')).toBe(false);
    expect(allowed({ defaultDeny: true, allowTools: ['terminal_execute'], allowShell: true }, 'terminal_execute')).toBe(true);
  });
});

describe('without defaultDeny', () => {
  it('keeps the old behaviour: unlisted tools run, an unset flag grants its capability', () => {
    expect(allowed({}, 'memory_store')).toBe(true);
    expect(allowed({}, 'terminal_execute')).toBe(true);
    expect(allowed({ allowShell: false }, 'terminal_execute')).toBe(false);
  });
});

describe('capability table', () => {
  const traced: Record<string, Array<'shell' | 'network' | 'fileWrite'>> = {
    session_export: ['fileWrite'],
    memory_export: ['fileWrite'],
    'hooks_build-agents': ['fileWrite'],
    ...Object.fromEntries([
      'score', 'genome', 'mcp_scan', 'threat_model', 'oia_audit', 'audit_list', 'similarity',
      'drift_from_history', 'audit_trend', 'evolve', 'security_bench', 'bench', 'redblue', 'learn', 'gepa',
    ].map((op) => [`metaharness_${op}`, ['shell']])),
    federation_bbs_serve: ['network'],
    federation_bbs_sync: ['network'],
    'transfer_store-download': ['network', 'fileWrite'],
    ...Object.fromEntries(['create', 'prompt', 'status', 'events', 'list', 'control', 'interrupt', 'terminate']
      .map((op) => [`managed_agent_${op}`, ['network']])),
  };
  const field = { shell: 'allowShell', network: 'allowNetwork', fileWrite: 'allowFileWrite' } as const;

  it.each(Object.entries(traced))('%s is refused when its capability flag is false', (tool, capabilities) => {
    for (const capability of capabilities) {
      expect(checkCapabilityAllowed({ [field[capability]]: false }, tool).allowed, `${tool} ${capability}`).toBe(false);
    }
  });

  it('names only tools that exist in the source', () => {
    const root = path.resolve(__dirname, '..', 'src');
    const files = ['mcp-tools', 'ruvector'].flatMap((dir) =>
      fs.readdirSync(path.join(root, dir)).filter((f) => f.endsWith('.ts')).map((f) => path.join(root, dir, f)));
    const source = files.map((f) => fs.readFileSync(f, 'utf-8')).join('\n');
    for (const tool of Object.keys(MCP_TOOL_CAPABILITY)) {
      expect(source.includes(`name: '${tool}'`), tool).toBe(true);
    }
  });
});

describe('the repo policy under enforcement', () => {
  const policy = loadMcpPolicy(path.resolve(__dirname, '..', '..', '..', '..', '.harness', 'mcp-policy.json'));

  it('refuses unlisted, unknown and file-writing tools', () => {
    expect(policy).not.toBeNull();
    const audited = { ...policy!, auditLog: false };
    for (const tool of ['totally_unknown_tool', 'memory_export', 'metaharness_evolve', 'terminal_execute']) {
      expect(allowed(audited, tool), tool).toBe(false);
    }
  });

  it('reports the fields this server does not enforce, once', () => {
    expect(unenforcedPolicyFields(policy!)).toEqual(
      expect.arrayContaining(['requireApprovalForDangerous', 'toolTimeoutMs', 'dangerousPatterns', 'approvedServers']));
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const audited = { ...policy!, auditLog: false };
    evaluateToolCall(audited, 's', 'memory_store');
    evaluateToolCall(audited, 's', 'memory_store');
    const warnings = write.mock.calls.map(([chunk]) => String(chunk)).filter((s) => s.includes('does not enforce'));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('dangerousPatterns');
  });

  it('names allowTools as unenforced when defaultDeny is off', () => {
    expect(unenforcedPolicyFields({ allowTools: ['memory_*'] })).toContain('allowTools');
    expect(unenforcedPolicyFields({ defaultDeny: true, allowTools: ['memory_*'] })).not.toContain('allowTools');
  });
});
