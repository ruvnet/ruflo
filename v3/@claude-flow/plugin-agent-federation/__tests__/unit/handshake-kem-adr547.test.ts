import { describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { HandshakeService, type HandshakeKem } from '../../src/domain/services/handshake-service.js';
import { FederationNode } from '../../src/domain/entities/federation-node.js';

const caps = { agentTypes: [], maxConcurrentSessions: 1, supportedProtocols: ['websocket'], complianceModes: [] };
const peer = () => FederationNode.create({ nodeId: 'peer', publicKey: '', endpoint: 'ws://peer:1', capabilities: caps });

// Toy KEM: the "ciphertext" is the key itself. Enough to test the protocol logic, not the crypto.
const toyKem = (required = false): HandshakeKem => ({
  required,
  generate: async () => ({ offer: 'offer-' + randomBytes(4).toString('hex'), state: null }),
  encapsulate: async () => { const k = randomBytes(32); return { ciphertext: k.toString('base64'), sessionKey: k }; },
  decapsulate: async (_s, ct) => Buffer.from(ct, 'base64'),
});

let n = 0;
// signature = the exact payload, so binding changes make verification fail like a real signature would.
const svc = (kem?: HandshakeKem) => new HandshakeService({
  generateSessionId: () => `s-${++n}`, generateSessionToken: () => `t-${++n}`, generateNonce: () => `nonce-${++n}`,
  signChallenge: async (p) => 'sig:' + p,
  verifySignature: async (p, s) => s === 'sig:' + p,
  getLocalNodeId: () => 'local', getLocalPublicKey: () => 'k', getLocalCapabilities: () => ['send'],
  ...(kem ? { kem } : {}),
});

describe('ADR-547 phase 4: hybrid KEM in the federation handshake', () => {
  it('both sides end up with the same session key', async () => {
    const a = svc(toyKem()); const b = svc(toyKem());
    const ch = await a.initiateHandshake(peer());
    expect(ch.kemOffer).toBeTruthy();
    const resp = await b.respondToHandshake(ch);
    const res = await a.verifyChallenge(resp, peer());
    expect(res.success).toBe(true);
    expect(res.kemSessionKey!.equals(b.takeKemKey(ch.challengeId)!)).toBe(true);
    expect(b.takeKemKey(ch.challengeId)).toBeUndefined(); // released once
  });
  it('without KEM configured, the handshake is unchanged', async () => {
    const a = svc(); const b = svc();
    const ch = await a.initiateHandshake(peer());
    expect(ch.kemOffer).toBeUndefined();
    const res = await a.verifyChallenge(await b.respondToHandshake(ch), peer());
    expect(res.success).toBe(true);
    expect(res.kemSessionKey).toBeUndefined();
  });
  it('a swapped ciphertext breaks the signature', async () => {
    const a = svc(toyKem()); const b = svc(toyKem());
    const ch = await a.initiateHandshake(peer());
    const resp = await b.respondToHandshake(ch);
    const res = await a.verifyChallenge({ ...resp, kemCiphertext: randomBytes(32).toString('base64') }, peer());
    expect(res).toMatchObject({ success: false, error: expect.stringMatching(/signature/) });
  });
  it('stripping the ciphertext (downgrade) is detected, and refused outright when required', async () => {
    const a = svc(toyKem()); const b = svc(toyKem());
    const ch = await a.initiateHandshake(peer());
    const { kemCiphertext: _c, ...stripped } = await b.respondToHandshake(ch);
    expect((await a.verifyChallenge(stripped, peer())).success).toBe(false); // signature covered the binding
    const req = svc(toyKem(true)); const c = await req.initiateHandshake(peer());
    const plain = await svc().respondToHandshake({ ...c, kemOffer: undefined });
    expect(await req.verifyChallenge(plain, peer())).toMatchObject({ success: false, error: expect.stringMatching(/required hybrid/) });
  });
});
