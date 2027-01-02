import { describe, expect, test } from 'claude-code/testing'

import { connectedResult, connectedRun, mcpExecOf, sharedServerOf } from '../hooks/data/connected-mcp'

describe('connected Ruflo MCP transport', () => {
  test('routes exact published names and rejects other servers or ambiguous split owners', () => {
    expect(sharedServerOf('mission_get', ['mcp__ruflo__mission_get', 'mcp__ruflo-console__mission_get'])).toBe('ruflo')
    expect(sharedServerOf('memory_list', ['mcp__ruflo-memory__memory_list'])).toBe('ruflo-memory')
    expect(sharedServerOf('mission_get', ['mcp__ruflo-local__mission_get'])).toBeNull()
    expect(sharedServerOf('task_list', ['mcp__ruflo__task_list', 'mcp__ruflo-ops__task_list'])).toBe('ruflo')
    expect(sharedServerOf('task_list', ['mcp__ruflo-memory__task_list', 'mcp__ruflo-ops__task_list'])).toBeNull()
  })

  test('recognizes only an exact argv call on the configured Ruflo command', () => {
    const cli = ['npx', '--offline', '@claude-flow/cli']
    expect(mcpExecOf(cli, [...cli, 'mcp', 'exec', '-t', 'task_status', '-p', '{"taskId":"task-1"}'])).toEqual({ tool: 'task_status', args: { taskId: 'task-1' } })
    expect(mcpExecOf(cli, [...cli, 'mcp', 'exec', '-t', 'mission_get', '-p', '[]'])).toBeNull()
    expect(mcpExecOf(cli, [...cli, 'mcp', 'exec', '-t', 'task_status', '-p', '{}', '--other'])).toBeNull()
    expect(mcpExecOf(cli, ['other', 'mcp', 'exec', '-t', 'task_status', '-p', '{}'])).toBeNull()
  })

  test('prefers structured content, otherwise accepts only one complete JSON result', () => {
    const content = [{ type: 'text', text: '{"ok":true}' }]
    expect(connectedResult({ structuredContent: { data: [] }, content })).toEqual({ data: [] })
    expect(connectedResult({ content })).toEqual({ ok: true })
    expect(connectedResult({ content: [{ type: 'text', text: 'log\n{"ok":true}' }] })).toBeNull()
    expect(connectedResult({ content: [...content, ...content] })).toBeNull()
    expect(connectedResult({ content, isError: true })).toBeNull()
  })

  test('never converts a refused or malformed MCP answer to a successful process reply', async () => {
    const invocation = { tool: 'task_status', args: { taskId: 'task-1' } }
    expect(await connectedRun(async () => ({ content: [{ type: 'text', text: 'not JSON' }] }), invocation)).toMatchObject({ exitCode: 1, stdout: '' })
    expect(await connectedRun(async () => { throw new Error('private transport details') }, invocation)).toEqual({ exitCode: 1, stdout: '', stderr: 'Connected Ruflo MCP is unavailable; no local fallback' })
    expect(await connectedRun(async () => ({ isError: true, content: [{ type: 'text', text: 'private server details' }] }), invocation)).toEqual({ exitCode: 1, stdout: '', stderr: 'Connected Ruflo MCP refused the tool call' })
  })

  test('preserves a tool-level not-found result for the existing caller checks', async () => {
    const invocation = { tool: 'task_status', args: { taskId: 'task-1' } }
    const seen: unknown[] = []
    const result = await connectedRun(async (tool, args) => {
      seen.push(tool, args)
      return { structuredContent: { status: 'not_found', error: 'Task not found' } }
    }, invocation)
    expect(seen).toEqual(['task_status', { taskId: 'task-1' }])
    expect(result).toEqual({ exitCode: 0, stdout: 'Result:\n{"status":"not_found","error":"Task not found"}\n', stderr: '' })
  })
})
