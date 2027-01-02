import { describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

// #5533: the stdio dispatchers' `default:` branch answered every unknown method with -32601, notifications included,
// so an unhandled notification produced an error frame with no id that a client cannot correlate. JSON-RPC 2.0 §4.1:
// a notification gets no response. Requests with a falsy id (0, "") must still get one.
const BIN = (f: string) => join(__dirname, '..', 'bin', f);

function frames(entry: string, args: string[], chunk: string): Promise<Array<Record<string, any>>> {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [BIN(entry), ...args], { stdio: ['pipe', 'pipe', 'ignore'], env: { ...process.env, RUFLO_NO_SKILLS_SH: '1' } });
    const out: Array<Record<string, any>> = [];
    let buf = '';
    const timer = setTimeout(() => { p.kill('SIGKILL'); reject(new Error(`timeout; got ${JSON.stringify(out)}`)); }, 60_000);
    p.stdout.on('data', (d) => {
      buf += d;
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        let m: Record<string, any>;
        try { m = JSON.parse(line); } catch { continue; /* log line */ }
        if (m?.jsonrpc !== '2.0') continue;
        out.push(m);
        // Messages are handled in order, so once the trailing ping is answered every earlier frame has been written.
        if (m.id === 'last') { clearTimeout(timer); p.kill('SIGKILL'); resolve(out); }
      }
    });
    p.stdin.write(chunk);
  });
}

const built = existsSync(join(__dirname, '..', 'dist', 'src', 'index.js'));

describe.skipIf(!built).each([
  ['cli.js', ['mcp', 'start']],
  ['mcp-server.js', []],
])('bin/%s stdio notifications', (entry, args) => {
  it('does not answer an unhandled notification, but still answers falsy-id requests', async () => {
    const chunk = [
      { jsonrpc: '2.0', method: 'notifications/roots/list_changed' },
      { jsonrpc: '2.0', id: 0, method: 'no/such/method' },
      { jsonrpc: '2.0', id: '', method: 'no/such/method' },
      { jsonrpc: '2.0', id: 'last', method: 'ping' },
    ].map((m) => `${JSON.stringify(m)}\n`).join('');

    const out = await frames(entry, args, chunk);

    expect(out.filter((m) => !('id' in m) || m.id === null)).toEqual([]);
    expect(out.map((m) => m.id)).toEqual([0, '', 'last']);
    expect(out[0].error.code).toBe(-32601);
    expect(out[1].error.code).toBe(-32601);
    expect(out[2].result).toEqual({});
  });
});
