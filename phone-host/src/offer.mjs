// The pairing offer the phone scans or pastes: `ruflo://pair?code=<base64url JSON>`.
// Same payload as Orca's PAIRING_OFFER_VERSION 2 (src/shared/pairing.ts, MIT, see NOTICE).
// The RuFlo phone app accepts `ruflo://pair` and `orca://pair`; the code alone also pastes.

export const PAIRING_OFFER_VERSION = 2;
const SCHEMES = new Set(['ruflo', 'orca']);

/**
 * @param {{ endpoint: string, deviceToken: string, publicKeyB64: string, deviceId: string, scheme?: 'ruflo'|'orca' }} o
 * @returns {{ url: string, code: string }}
 */
export function encodePairingOffer({ endpoint, deviceToken, publicKeyB64, deviceId, scheme = 'ruflo' }) {
  if (!SCHEMES.has(scheme)) throw new Error(`unknown pairing scheme: ${scheme}`);
  if (!/^ws:\/\/[^/\s]+\/mobile$/.test(endpoint)) throw new Error('endpoint must be ws://<host>:<port>/mobile');
  if (!/^[A-Za-z0-9+/]{43}=$/.test(publicKeyB64)) throw new Error('host public key must be canonical 32-byte base64');
  if (!deviceToken || deviceToken.length > 512) throw new Error('bad device token');
  if (!deviceId || deviceId.length > 128) throw new Error('bad device id');
  const offer = { v: PAIRING_OFFER_VERSION, endpoint, deviceToken, publicKeyB64, pairedDeviceId: deviceId, scope: 'mobile' };
  const code = Buffer.from(JSON.stringify(offer), 'utf8').toString('base64url');
  return { url: `${scheme}://pair?code=${code}`, code };
}

/** Reads a link or a bare code back into an offer (for tests and `ruflo-phone doctor`). */
export function decodePairingOffer(input) {
  const text = String(input).trim();
  let code = text;
  if (/^[a-z]+:\/\//i.test(text)) {
    const u = new URL(text);
    if (!SCHEMES.has(u.protocol.slice(0, -1)) || u.hostname !== 'pair') throw new Error('not a pairing link');
    code = u.searchParams.get('code') ?? '';
  }
  if (!/^[A-Za-z0-9_-]+$/.test(code)) throw new Error('invalid pairing code');
  const offer = JSON.parse(Buffer.from(code, 'base64url').toString('utf8'));
  if (offer?.v !== PAIRING_OFFER_VERSION) throw new Error('unsupported pairing offer version');
  return offer;
}
