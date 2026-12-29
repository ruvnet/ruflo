import WebSocket, { WebSocketServer } from 'ws';
const MAX_CONN = 500, MAX_PAYLOAD = 256 * 1024; let active = 0;
/** Live proxied connections (each counted once, however it closes). */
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
    const up = new WebSocket(relayUrl, { perMessageDeflate: false, maxPayload: MAX_PAYLOAD });
    up.once('open', () => wss.handleUpgrade(req, socket, head, (client) => {
      active++;
      client.on('message', (d) => { if (up.readyState === WebSocket.OPEN) up.send(d.toString()); });
      up.on('message', (d) => { if (client.readyState === WebSocket.OPEN) client.send(d.toString()); });
      // close and error can both fire on both sockets; release the slot only once.
      let released = false;
      const closeBoth = () => {
        if (!released) { released = true; active--; }
        try { client.close(); } catch {} try { up.close(); } catch {}
      };
      client.once('close', closeBoth); up.once('close', closeBoth);
      client.once('error', closeBoth); up.once('error', closeBoth);
    }));
    up.once('error', () => { socket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n'); socket.destroy(); });
  });
  return wss;
}
