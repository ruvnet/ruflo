/**
 * Adapter that plugs the hybrid X25519 + ML-KEM exchange into the federation handshake
 * (ADR-547 phase 4). The federation plugin takes no crypto dependency; the CLI injects this.
 */
import { generateKemKeyPair, kemPublic, hybridEncapsulate, hybridDecapsulate, type HybridKemKeyPair, type HybridKemPublicKey, type HybridCiphertext, type KemLevel } from './hybrid-kem.js';

const b64 = (u: Uint8Array | Buffer) => Buffer.from(u).toString('base64');
const u8 = (s: string) => new Uint8Array(Buffer.from(s, 'base64'));

export interface FederationKem {
  required?: boolean;
  generate(): Promise<{ offer: string; state: HybridKemKeyPair }>;
  encapsulate(offer: string): Promise<{ ciphertext: string; sessionKey: Buffer }>;
  decapsulate(state: unknown, ciphertext: string): Promise<Buffer>;
}

export function createFederationKem(opts: { level?: KemLevel; required?: boolean } = {}): FederationKem {
  const level = opts.level ?? 768;
  return {
    required: opts.required,
    async generate() {
      const kp = await generateKemKeyPair(level);
      const p = kemPublic(kp);
      return { offer: JSON.stringify({ l: p.level, x: b64(p.x25519), m: b64(p.mlkem!) }), state: kp };
    },
    async encapsulate(offer) {
      const o = JSON.parse(offer) as { l: KemLevel; x: string; m: string };
      if (o.l !== 768 && o.l !== 1024) throw new Error('unsupported KEM level');
      const peer: HybridKemPublicKey = { level: o.l, x25519: Buffer.from(o.x, 'base64'), mlkem: u8(o.m) };
      const e = await hybridEncapsulate(peer);
      return { ciphertext: JSON.stringify({ x: b64(e.ciphertext.x25519), m: b64(e.ciphertext.mlkem!) }), sessionKey: e.sessionKey };
    },
    async decapsulate(state, ciphertext) {
      const c = JSON.parse(ciphertext) as { x: string; m: string };
      const ct: HybridCiphertext = { x25519: Buffer.from(c.x, 'base64'), mlkem: u8(c.m) };
      return hybridDecapsulate(state as HybridKemKeyPair, ct);
    },
  };
}
