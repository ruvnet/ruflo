import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import WebSocket, { WebSocketServer } from 'ws';
import { attachWsProxy, activeConnections } from '../src/ws-proxy.mjs';

const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
const settle = () => new Promise((r) => setTimeout(r, 100));

test('ws proxy releases each connection slot exactly once (#4752)', async () => {
  const relay = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise((r) => relay.once('listening', r));
  const relayUrl = `ws://127.0.0.1:${relay.address().port}`;
  const server = createServer();
  const wss = attachWsProxy(server, relayUrl);
  const port = await listen(server);
  const before = activeConnections();
  try {
    for (let i = 0; i < 3; i++) {
      const c = new WebSocket(`ws://127.0.0.1:${port}/relay`);
      await new Promise((r, j) => { c.once('open', r); c.once('error', j); });
      await settle();
      assert.equal(activeConnections(), before + 1);
      c.close();
      await settle();
      // close fires on both the client side and the relay side; the slot must be freed once.
      assert.equal(activeConnections(), before);
    }
    // Relay side going away first must also free exactly one slot.
    const c = new WebSocket(`ws://127.0.0.1:${port}/relay`);
    await new Promise((r, j) => { c.once('open', r); c.once('error', j); });
    await settle();
    for (const s of relay.clients) s.terminate();
    await settle();
    assert.equal(activeConnections(), before);
  } finally {
    wss.close(); server.close(); relay.close();
  }
});

test('a client that leaves while the relay connects frees its slot and the relay socket', async () => {
  const { createConnection } = await import('node:net');
  // Relay that takes 300 ms to finish each handshake, and counts open sockets.
  const relayHttp = createServer();
  const relayWss = new WebSocketServer({ noServer: true });
  let relayOpen = 0;
  relayHttp.on('upgrade', (req, sock, head) => {
    setTimeout(() => {
      if (sock.destroyed) return;
      relayWss.handleUpgrade(req, sock, head, (ws) => { relayOpen++; ws.once('close', () => { relayOpen--; }); });
    }, 300);
  });
  const relayPort = await listen(relayHttp);
  const server = createServer();
  const wss = attachWsProxy(server, `ws://127.0.0.1:${relayPort}`);
  const port = await listen(server);
  const before = activeConnections();
  try {
    for (let i = 0; i < 20; i++) {
      const s = createConnection(port, '127.0.0.1', () => {
        s.write('GET /relay HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
          + 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n');
        setTimeout(() => s.destroy(), 50);
      });
      s.on('error', () => {});
    }
    await new Promise((r) => setTimeout(r, 800));
    assert.equal(activeConnections(), before, 'every pending slot is released');
    assert.equal(relayOpen, 0, 'no relay connection outlives its client');
  } finally {
    // Force-close anything left over so a regression fails the assertion instead of hanging.
    for (const ws of relayWss.clients) ws.terminate();
    wss.close(); server.close(); relayHttp.close();
    server.closeAllConnections(); relayHttp.closeAllConnections();
  }
});
