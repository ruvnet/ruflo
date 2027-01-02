import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { mkdtempSync, rmSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Stage the real wrappers so a preexisting node_modules cannot select a published CLI.
const source = new URL('../../../../../../', import.meta.url);
const stage = mkdtempSync(join(tmpdir(), 'ruflo-install-'));
after(() => rmSync(stage, { recursive: true, force: true }));
const root = pathToFileURL(stage + '/');
const cli = 'v3/@claude-flow/cli/';
for (const file of ['package.json', 'bin/cli.js', 'ruflo/package.json', 'ruflo/bin/ruflo.js']) {
  cpSync(new URL(file, source), new URL(file, root));
}
for (const destination of [cli, 'node_modules/@claude-flow/cli/']) {
  for (const file of ['package.json', 'bin/cli.js', 'bin/ai-auth']) {
    cpSync(new URL(cli + file, source), new URL(destination + file, root), { recursive: true });
  }
}
const entries = ['ruflo/bin/ruflo.js', 'bin/cli.js', 'v3/@claude-flow/cli/bin/cli.js'];
function run(args, stdin = '', env = {}, entry = entries[0]) {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [fileURLToPath(new URL(entry, root)), ...args], {
      env: { PATH: process.env.PATH, OPENAI_API_KEY: 'canary', ANTHROPIC_API_KEY: 'canary', ...env },
      timeout: 8000,
    });
    let out = '',
      err = '';
    proc.stdout.on('data', (d) => {
      out += d;
    });
    proc.stderr.on('data', (d) => {
      err += d;
    });
    proc.on('error', reject);
    proc.stdin.on('error', (e) => {
      if (e.code !== 'EPIPE') reject(e);
    });
    proc.stdin.end(stdin);
    proc.on('close', (code) => resolve({ code, out, err }));
  });
}

test('all CLI entry points expose help without loading models and still report version', async () => {
  for (const entry of entries) {
    const result = await run(['ai-auth', '--help'], '', {}, entry);
    assert.equal(result.code, 0, result.err);
    assert.match(result.out, /chatgpt.*claude.*local/);
    assert.match((await run(['--version'], '', {}, entry)).out, /v\d+\.\d+\.\d+/);
  }
});

test('ruflo process through real HTTP returns only inference JSON and no credentials', async (t) => {
  const calls = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    calls.push({ path: req.url, headers: req.headers, body });
    res.setHeader('Content-Type', 'application/json');
    res.end(
      JSON.stringify(
        req.url === '/api/tags'
          ? { models: [{ name: 'tiny:latest', size: 2048 }] }
          : { response: 'pong', done: true },
      ),
    );
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const result = await run(
    ['ai-auth', 'generate', 'local', '--model', 'tiny:latest', '--max-tokens', '32'],
    'ping',
    { RUFLO_OLLAMA_PORT: String(server.address().port), RUFLO_CLAUDE_ACCESS_TOKEN: 'canary' },
  );
  assert.equal(result.code, 0, result.err);
  assert.deepEqual(JSON.parse(result.out), {
    provider: 'local',
    billing: 'local',
    model: 'tiny:latest',
    text: 'pong',
  });
  assert.equal(result.err, '');
  assert.deepEqual(
    calls.map((x) => x.path),
    ['/api/tags', '/api/generate'],
  );
  assert.doesNotMatch(JSON.stringify(calls), /canary|authorization|x-api-key/i);
  const body = JSON.parse(calls[1].body);
  assert.equal(body.prompt, 'ping');
  assert.equal(body.options.num_predict, 32);
});

test('missing authority, unknown flags and oversized stdin fail closed without leaking input', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ruflo-test-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  for (const args of [
    ['generate', 'claude', '--model', 'test'],
    ['generate', 'chatgpt', '--model', 'test'],
    ['generate', 'local', '--model', 'test', '--token', 'canary'],
    ['generate', 'auto', '--model', 'test'],
    ['generate', 'local', '--model', 'test'],
    ['login', 'local'],
  ]) {
    const result = await run(
      ['ai-auth', ...args],
      args.length === 4 && args[1] === 'local' ? 'canary'.repeat(12000) : 'canary',
      { HOME: home, USERPROFILE: home },
    );
    assert.equal(result.code, 1, result.err);
    assert.equal(result.out, '');
    assert.doesNotMatch(result.err, /canary|node:internal|Error:|\n +at /);
    assert.match(result.err, /ai-auth/);
  }
});

test('ChatGPT login refuses to put the authorization link in redirected logs', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ruflo-login-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const result = await run(['ai-auth', 'login', 'chatgpt'], '', { HOME: home, USERPROFILE: home });
  assert.equal(result.code, 1);
  assert.match(result.err, /terminal/);
  assert.doesNotMatch(result.err, /authorize\?|state=|nonce=/);
});

test('both cloud paths through the installed Ruflo process use only the selected credential', async (t) => {
  const { writeFileSync, mkdirSync } = await import('node:fs');
  const home = mkdtempSync(join(tmpdir(), 'ruflo-cloud-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, '.ruflo-ai-auth');
  mkdirSync(dir, { mode: 0o700 });
  writeFileSync(
    join(dir, 'profile-work.json'),
    JSON.stringify({
      id: 'oaiapp_test',
      subject: 'example',
      scope: 'resource.invoke chatgpt.tokens.use.direct',
      access_token: 'fixture',
      refresh_token: 'example',
      expires: Date.now() + 60000,
    }),
    { mode: 0o600 },
  );

  // Replace HTTPS in the test process only. No host overrides in the production API.
  const mock = `
    import assert from 'node:assert/strict';
    globalThis.fetch = async (url, opts) => {
      const headers = new Headers(opts.headers);
      assert.equal(headers.has('x-api-key'), false);
      assert.equal(opts.redirect, 'error');
      const body = JSON.parse(opts.body);
      if (url === 'https://api.openai.com/v1/responses') {
        assert.equal(headers.get('authorization'), 'Bearer fixture');
        assert.equal(body.input[0].content, 'ping');
        assert.equal(body.store, false);
        assert.equal(body.stream, true);
        assert.equal(body.max_output_tokens, undefined);
        return new Response(['data: {"type":"response.output_text.delta","delta":"plan"}',
          'data: {"type":"response.completed"}', ''].join('\\n\\n'),
          {headers:{'content-type':'text/event-stream'}});
      }
      assert.equal(url, 'https://api.anthropic.com/v1/messages');
      assert.equal(headers.get('authorization'), 'Bearer linked');
      assert.equal(headers.get('anthropic-user-profile-id'), 'uprof_work');
      assert.equal(body.billing_policy.bill_to, 'user_profile');
      assert.equal(body.messages[0].content, 'ping');
      assert.equal(body.max_tokens, 512);
      return Response.json({content:[{type:'text',text:'customer'}]});
    };
  `;
  const env = {
    HOME: home,
    RUFLO_CHATGPT_ACCOUNT: 'work',
    RUFLO_CLAUDE_ACCESS_TOKEN: 'linked',
    RUFLO_CLAUDE_USER_PROFILE_ID: 'uprof_work',
    NODE_OPTIONS: '--import=data:text/javascript;base64,' + Buffer.from(mock).toString('base64'),
  };
  for (const [provider, billing, text] of [
    ['chatgpt', 'chatgpt-plan', 'plan'],
    ['claude', 'claude-linked', 'customer'],
  ]) {
    const r = await run(['ai-auth', 'generate', provider, '--model', 'test'], 'ping', env);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.err, '');
    assert.deepEqual(JSON.parse(r.out), { provider, billing, model: 'test', text });
  }
});
