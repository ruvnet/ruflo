import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import test from 'node:test';
import { createLocal } from '../local.js';

const query = { model: 'tiny', prompt: 'private prompt', maxTokens: 12 };
const localModel = { name: 'tiny:latest', size: 1024 };

async function fixture(t, { tags = [localModel], reply } = {}) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push({ path: req.url, method: req.method, headers: req.headers, body });
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/tags') res.end(JSON.stringify({ models: tags }));
    else if (reply) reply(res);
    else res.end(JSON.stringify({ done: true, response: 'answer' }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return { requests, client: createLocal({ port: server.address().port }) };
}

test('local generation checks installed model and sends a bounded, credential free request', async (t) => {
  const { client, requests } = await fixture(t);
  assert.equal(await client.generate(query), 'answer');
  assert.deepEqual(
    requests.map((r) => [r.method, r.path]),
    [
      ['GET', '/api/tags'],
      ['POST', '/api/generate'],
    ],
  );
  assert.equal(requests[0].body, '');
  for (const { headers } of requests) {
    assert.match(headers.host, /^127\.0\.0\.1:\d+$/);
    for (const key of ['authorization', 'cookie', 'proxy-authorization', 'x-api-key'])
      assert.equal(headers[key], undefined);
  }
  assert.deepEqual(JSON.parse(requests[1].body), {
    model: 'tiny',
    prompt: query.prompt,
    stream: false,
    options: { num_predict: 12 },
  });
});

test('rejects invalid ports and cloud model references before connecting', async (t) => {
  for (const port of [0, -1, 65536, 1.5, '1@elsewhere', null]) assert.throws(() => createLocal({ port }));
  const { client, requests } = await fixture(t);
  for (const model of [
    'tiny:CLOUD',
    'tiny:1b-cloud',
    'tiny@cloud',
    'tiny:cloud:latest',
    '../tiny',
    'https://elsewhere',
  ]) {
    await assert.rejects(client.generate({ ...query, model }));
  }
  await assert.rejects(client.generate({ ...query, signal: AbortSignal.abort() }));
  assert.equal(requests.length, 0);
});

test('does not send a prompt to missing models or local aliases for remote models', async (t) => {
  for (const tags of [
    [],
    [{ ...localModel, remote_host: 'https://example.org' }],
    [{ ...localModel, remote_model: 'tiny' }],
  ]) {
    const { client, requests } = await fixture(t, { tags });
    await assert.rejects(client.generate(query));
    assert.deepEqual(
      requests.map((r) => r.path),
      ['/api/tags'],
    );
  }
});

test('refuses redirects, body leaks, partial responses, remote replies and oversized data', async (t) => {
  for (const reply of [
    (res) => res.writeHead(307, { Location: '/redirect' }).end(),
    (res) => res.writeHead(500).end(query.prompt),
    (res) => res.end(query.prompt),
    (res) => res.end(JSON.stringify({ done: false, response: query.prompt })),
    (res) => res.end(JSON.stringify({ done: true, remote_host: 'example', response: query.prompt })),
    (res) => {
      res.write('{"done":true,"response":"');
      res.end('x'.repeat(2 ** 20) + '"}');
    },
  ]) {
    const { client, requests } = await fixture(t, { reply });
    await assert.rejects(client.generate(query), (error) => !error.message.includes(query.prompt));
    assert.equal(requests.length, 2);
  }
});

test('cancels without waiting for the server to finish', { timeout: 3000 }, async (t) => {
  const abort = new AbortController();
  const { client } = await fixture(t, {
    reply: (res) => {
      res.write('{');
      abort.abort();
    },
  });
  await assert.rejects(client.generate({ ...query, signal: abort.signal }));
});
