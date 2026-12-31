import WebSocket, { WebSocketServer } from 'ws';
const MAX_CONN = 500, MAX_PAYLOAD = 256 * 1024, UPSTREAM_HANDSHAKE_MS = 10_000; let active = 0;
/**
 * Connection slots in use: proxied connections plus upgrades still waiting on
 * the relay. Each is counted once, however it closes.
 */
export const activeConnections = () => active;
// Transparent WebSocket proxy: client <-> this gateway <-> Nostr relay.
export function attachWsProxy(server, relayUrl, paths = ['/', '/relay']) {
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: MAX_PAYLOAD });
  server.on('upgrade', (req, socket, head) => {
    // This is a plain event listener: anything thrown here is an uncaught exception that stops
    // the process. A client reset while the upstream connects emits 'error' on the raw socket.
    socket.on('error', () => {});
    let path = null;
    try { path = new URL(String(req.url || '/'), 'http://x').pathname; } catch { /* unparseable target */ }
    if (path === null) { socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); socket.destroy(); return; }
    if (!paths.includes(path)) { socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n'); socket.destroy(); return; }
    if (active >= MAX_CONN) { socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n'); socket.destroy(); return; }
    // Take the slot before dialling the relay, so pending upgrades count against MAX_CONN.
    active++;
    let released = false;
    const release = () => { if (!released) { released = true; active--; } };
    let upgraded = false;
    const up = new WebSocket(relayUrl, { perMessageDeflate: false, maxPayload: MAX_PAYLOAD, handshakeTimeout: UPSTREAM_HANDSHAKE_MS });
    // The client can leave while the relay is still connecting; drop the relay side with it.
    socket.once('close', () => { if (!upgraded) { release(); try { up.terminate(); } catch {} } });
    up.once('open', () => {
      if (socket.destroyed) { release(); try { up.terminate(); } catch {} return; }
      wss.handleUpgrade(req, socket, head, (client) => {
        upgraded = true;
        client.on('message', (d) => { if (up.readyState === WebSocket.OPEN) up.send(d.toString()); });
        up.on('message', (d) => { if (client.readyState === WebSocket.OPEN) client.send(d.toString()); });
        // close and error can both fire on both sockets; release the slot only once.
        const closeBoth = () => {
          release();
          try { client.close(); } catch {} try { up.close(); } catch {}
        };
        client.once('close', closeBoth); up.once('close', closeBoth);
        client.once('error', closeBoth); up.once('error', closeBoth);
      });
    });
    up.once('error', () => {
      if (upgraded) return; // the closeBoth handlers own an upgraded connection
      release();
      if (!socket.destroyed) { socket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n'); socket.destroy(); }
    });
  });
  return wss;
}
