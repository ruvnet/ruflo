// A phone for tests, built on Orca's own phone-side E2EE v2 client (test/fixtures/orca-e2ee-v2.mjs),
// so the host is checked against the real client rather than one written from the same reading.
import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { createPairedE2EEClientHandshake, NODE_PAIRED_E2EE_PRIMITIVES } from '../fixtures/orca-e2ee-v2.mjs';

export async function connectPhone(offer, { deviceToken = offer.deviceToken, timeoutMs = 5000 } = {}) {
  const h = createPairedE2EEClientHandshake({ primitives: NODE_PAIRED_E2EE_PRIMITIVES, hostPublicKeyB64: offer.publicKeyB64, framing: 'v2', transport: 'direct' });
  const ws = new WebSocket(offer.endpoint);
  ws.on('error', () => {});
  let closeCode = null;
  const closed = new Promise((r) => ws.once('close', (code) => { closeCode = code; r(code); }));
  const next = () => new Promise((ok, fail) => {
    const t = setTimeout(() => fail(Error('timeout')), timeoutMs);
    const on = (d) => { clearTimeout(t); ok(d.toString()); };
    ws.once('message', on);
    closed.then(() => { clearTimeout(t); ws.off('message', on); fail(Object.assign(Error('closed'), { closeCode })); });
  });
  await new Promise((ok, fail) => { ws.once('open', ok); ws.once('error', fail); });
  const ready = next();
  ws.send(h.helloText());
  if (h.acceptReadyText(await ready) !== 'accepted') throw Error('ready rejected');
  const authReply = next();
  ws.send(await h.sealAuth({ kind: 'token', deviceToken }));
  const reply = h.channel.openText(await authReply);
  const verdict = reply === null ? { kind: 'invalid' } : h.classifyAuthReply(reply);
  if (verdict.kind !== 'authenticated') { ws.close(); throw Object.assign(Error('not authenticated'), { verdict }); }

  const pending = new Map();
  const streams = new Map();
  ws.on('message', (d) => {
    const m = JSON.parse(h.channel.openText(d.toString()) ?? 'null');
    const st = m && streams.get(m.id);
    if (st) { st.frames.push(m); for (const w of [...st.waiters]) w(); return; }
    const p = m && pending.get(m.id);
    if (p) { pending.delete(m.id); p(m); }
  });
  return {
    ws, closed, get closeCode() { return closeCode; },
    /** Resolves with the whole reply envelope. */
    call(method, params) {
      const id = randomUUID();
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => { pending.delete(id); reject(Error(`timeout: ${method}`)); }, timeoutMs);
        closed.then(() => { clearTimeout(t); reject(Object.assign(Error('closed'), { closeCode })); });
        pending.set(id, (m) => { clearTimeout(t); resolve(m); });
        ws.send(h.channel.sealText(JSON.stringify({ id, deviceToken, method, params })));
      });
    },
    /** Opens a stream; until(pred) resolves with the first frame matching pred. */
    stream(method, params) {
      const id = randomUUID();
      const st = { id, frames: [], waiters: new Set() };
      streams.set(id, st);
      ws.send(h.channel.sealText(JSON.stringify({ id, deviceToken, method, params })));
      st.until = (pred, ms = timeoutMs) => new Promise((resolve, reject) => {
        const check = () => { const f = st.frames.find(pred); if (f) { st.waiters.delete(check); clearTimeout(t); resolve(f); return true; } return false; };
        const t = setTimeout(() => { st.waiters.delete(check); reject(Error(`timeout waiting on ${method}: ${JSON.stringify(st.frames.map((f) => f.result?.type ?? f.error?.code)).slice(0, 300)}`)); }, ms);
        if (!check()) st.waiters.add(check);
      });
      return st;
    },
    /** Seals a request without sending it, to test counter ordering. */
    seal(obj) { return h.channel.sealText(JSON.stringify(obj)); },
    close() { ws.close(); return closed; },
  };
}
