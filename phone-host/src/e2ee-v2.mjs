// Host side of the phone app's E2EE v2 channel ("orca-mobile-e2ee/v2").
//
// Ported from Orca (MIT, Copyright (c) 2026 Lovecast Inc.), source commit
// 98e7dbecfedb732abc2358c8aff4a5d7e98f642a:
//   src/shared/mobile-e2ee-v2-contract.ts      (hello/ready validation, transcript)
//   src/shared/mobile-e2ee-v2-framing.ts       (frame seal/open)
//   src/shared/mobile-e2ee-v2-node-key-schedule.ts
//   src/main/runtime/rpc/mobile-e2ee-v2-desktop-session.ts
// See NOTICE. Only the direct (non-relay) transport is implemented, and only
// v2: a legacy hello is refused.
import { createHash, hkdfSync, timingSafeEqual } from 'node:crypto';
import nacl from 'tweetnacl';

export const PROTOCOL = 'orca-mobile-e2ee';
const TRANSCRIPT_DOMAIN = 'orca-mobile-e2ee/v2/transcript';
const SALT_LABEL = Buffer.from('orca-mobile-e2ee/v2/salt\0');
const INFO_LABEL = Buffer.from('orca-mobile-e2ee/v2/session\0');
const NONCE_LENGTH = 24;
const SESSION_ID_LENGTH = 32;
const HEADER_LENGTH = SESSION_ID_LENGTH + 1 + 1 + 8;
const FRAME_VERSION = 2;
/** Largest text frame accepted from a phone, base64 characters (4 MiB of JSON plus overhead). */
export const MAX_TEXT_FRAME_CHARS = Math.ceil((4 * 1024 * 1024 + 82) / 3) * 4;

const utf8 = (s) => Buffer.from(s, 'utf8');
function uint32(n) { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; }
const numberList = (values) => Buffer.concat([uint32(values.length), ...values.map(uint32)]);
const stringList = (values) => Buffer.concat([uint32(values.length), ...values.map((v) => { const b = utf8(v); return Buffer.concat([uint32(b.length), b]); })]);

function isRecord(v) { return typeof v === 'object' && v !== null && !Array.isArray(v); }
function hasExactKeys(v, keys) {
  if (!isRecord(v)) return false;
  const a = Object.keys(v).sort(); const e = [...keys].sort();
  return a.length === e.length && a.every((k, i) => k === e[i]);
}

/** Canonical standard base64 of exactly `length` bytes, or null. */
export function decodeCanonicalBase64(value, length) {
  if (typeof value !== 'string' || value.length !== Math.ceil(length / 3) * 4) return null;
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) return null;
  const bytes = Buffer.from(value, 'base64');
  return bytes.length === length && bytes.toString('base64') === value ? bytes : null;
}

function validCapabilities(v) {
  return hasExactKeys(v, ['framing', 'payloadKinds']) && Array.isArray(v.framing) && v.framing.length === 1 && v.framing[0] === 2
    && Array.isArray(v.payloadKinds) && v.payloadKinds.length === 2 && v.payloadKinds[0] === 'text' && v.payloadKinds[1] === 'binary';
}

/** The only context this host accepts: a direct connection from a phone. */
function validDirectContext(v) {
  return hasExactKeys(v, ['protocol', 'initiator', 'responder', 'transport'])
    && v.protocol === PROTOCOL && v.initiator === 'mobile' && v.responder === 'desktop' && v.transport === 'direct';
}

function encodeTranscript(hello, ready, k) {
  const fields = [
    ['domain', utf8(TRANSCRIPT_DOMAIN)],
    ['mobile-to-desktop.type', utf8(hello.type)],
    ['mobile-to-desktop.version', uint32(hello.v)],
    ['mobile-to-desktop.client-public-key', k.clientPublicKey],
    ['mobile-to-desktop.client-nonce', k.clientNonce],
    ['mobile-to-desktop.capabilities.framing', numberList(hello.capabilities.framing)],
    ['mobile-to-desktop.capabilities.payload-kinds', stringList(hello.capabilities.payloadKinds)],
    ['mobile-to-desktop.context.protocol', utf8(hello.context.protocol)],
    ['mobile-to-desktop.context.initiator', utf8(hello.context.initiator)],
    ['mobile-to-desktop.context.responder', utf8(hello.context.responder)],
    ['mobile-to-desktop.context.transport', utf8(hello.context.transport)],
    ['mobile-to-desktop.context.relay-host-id', utf8('')],
    ['desktop-to-mobile.type', utf8(ready.type)],
    ['desktop-to-mobile.version', uint32(ready.v)],
    ['desktop-to-mobile.desktop-public-key', k.desktopPublicKey],
    ['desktop-to-mobile.client-nonce-echo', k.clientNonce],
    ['desktop-to-mobile.desktop-nonce', k.desktopNonce],
    ['desktop-to-mobile.selection.framing', uint32(ready.selection.framing)],
    ['desktop-to-mobile.selection.payload-kinds', stringList(ready.selection.payloadKinds)],
    ['desktop-to-mobile.context.protocol', utf8(ready.context.protocol)],
    ['desktop-to-mobile.context.initiator', utf8(ready.context.initiator)],
    ['desktop-to-mobile.context.responder', utf8(ready.context.responder)],
    ['desktop-to-mobile.context.transport', utf8(ready.context.transport)],
    ['desktop-to-mobile.context.relay-host-id', utf8('')],
  ];
  return Buffer.concat(fields.map(([name, value]) => Buffer.concat([uint32(utf8(name).length), utf8(name), uint32(value.length), value])));
}

const sha256 = (b) => createHash('sha256').update(b).digest();

function keySchedule(sharedSecret, transcript, clientNonce, desktopNonce) {
  const transcriptHash = sha256(transcript);
  const salt = sha256(Buffer.concat([SALT_LABEL, clientNonce, desktopNonce]));
  const info = Buffer.concat([INFO_LABEL, transcriptHash]);
  const out = Buffer.from(hkdfSync('sha256', sharedSecret, salt, info, 96));
  return { m2d: out.subarray(0, 32), d2m: out.subarray(32, 64), sessionId: out.subarray(64, 96), transcriptHash };
}

function writeUint64(target, offset, value) {
  let r = value;
  for (let i = 7; i >= 0; i--) { target[offset + i] = Number(r & 0xffn); r >>= 8n; }
}
const directionByte = (d) => (d === 'mobile-to-desktop' ? 0 : 1);
const kindByte = (k) => (k === 'text' ? 0 : 1);

function frameHeader(sessionId, direction, kind, counter) {
  const h = Buffer.alloc(HEADER_LENGTH);
  sessionId.copy(h, 0);
  h[SESSION_ID_LENGTH] = directionByte(direction);
  h[SESSION_ID_LENGTH + 1] = kindByte(kind);
  writeUint64(h, SESSION_ID_LENGTH + 2, counter);
  return h;
}
function frameNonce(sessionId, direction, kind, counter) {
  const n = Buffer.alloc(NONCE_LENGTH);
  sessionId.copy(n, 0, 0, 12);
  n[12] = FRAME_VERSION; n[13] = directionByte(direction); n[14] = kindByte(kind); n[15] = 0;
  writeUint64(n, 16, counter);
  return n;
}

function sealFrame(payload, key, sessionId, direction, kind, counter) {
  const nonce = frameNonce(sessionId, direction, kind, counter);
  const box = nacl.secretbox(Buffer.concat([frameHeader(sessionId, direction, kind, counter), payload]), nonce, key);
  return Buffer.concat([nonce, Buffer.from(box)]);
}

function openFrame(frame, key, sessionId, direction, kind, counter) {
  if (frame.length < NONCE_LENGTH + nacl.secretbox.overheadLength + HEADER_LENGTH) return null;
  const nonce = frameNonce(sessionId, direction, kind, counter);
  if (!timingSafeEqual(frame.subarray(0, NONCE_LENGTH), nonce)) return null;
  const plain = nacl.secretbox.open(frame.subarray(NONCE_LENGTH), nonce, key);
  if (!plain) return null;
  const p = Buffer.from(plain);
  if (!timingSafeEqual(p.subarray(0, HEADER_LENGTH), frameHeader(sessionId, direction, kind, counter))) return null;
  return p.subarray(HEADER_LENGTH);
}

/**
 * One phone connection's v2 session, created from the phone's hello. Returns null for any hello
 * this host does not accept (legacy, relay, malformed), so the caller closes the socket.
 * @param {{ hello: unknown, hostSecretKey: Uint8Array, randomBytes?: (n: number) => Uint8Array }} args
 */
export function createHostSession({ hello, hostSecretKey, randomBytes = (n) => nacl.randomBytes(n) }) {
  if (!hasExactKeys(hello, ['type', 'v', 'clientPublicKeyB64', 'clientNonceB64', 'capabilities', 'context'])) return null;
  if (hello.type !== 'e2ee_hello' || hello.v !== 2 || !validCapabilities(hello.capabilities) || !validDirectContext(hello.context)) return null;
  const clientPublicKey = decodeCanonicalBase64(hello.clientPublicKeyB64, 32);
  const clientNonce = decodeCanonicalBase64(hello.clientNonceB64, 32);
  if (!clientPublicKey || !clientNonce) return null;
  const hostKeys = nacl.box.keyPair.fromSecretKey(hostSecretKey);
  const desktopNonce = Buffer.from(randomBytes(32));
  const desktopPublicKey = Buffer.from(hostKeys.publicKey);
  const ready = {
    type: 'e2ee_ready', v: 2,
    desktopPublicKeyB64: desktopPublicKey.toString('base64'),
    clientNonceB64: hello.clientNonceB64,
    desktopNonceB64: desktopNonce.toString('base64'),
    selection: { framing: 2, payloadKinds: ['text', 'binary'] },
    context: { ...hello.context },
  };
  const shared = Buffer.from(nacl.box.before(clientPublicKey, hostSecretKey));
  const transcript = encodeTranscript(hello, ready, { clientPublicKey, clientNonce, desktopPublicKey, desktopNonce });
  const s = keySchedule(shared, transcript, clientNonce, desktopNonce);
  let inbound = 0n; let outbound = 0n;
  return {
    ready,
    transcriptHashB64: s.transcriptHash.toString('base64'),
    /** @returns {string|null} plaintext, or null when the frame is not authentic or out of order */
    openText(frameB64) {
      if (typeof frameB64 !== 'string' || frameB64.length > MAX_TEXT_FRAME_CHARS) return null;
      const frame = Buffer.from(frameB64, 'base64');
      if (frame.toString('base64') !== frameB64) return null;
      const p = openFrame(frame, s.m2d, s.sessionId, 'mobile-to-desktop', 'text', inbound);
      if (!p) return null;
      inbound++;
      return p.toString('utf8');
    },
    openBinary(frame) {
      const p = openFrame(Buffer.from(frame), s.m2d, s.sessionId, 'mobile-to-desktop', 'binary', inbound);
      if (!p) return null;
      inbound++;
      return p;
    },
    sealText(plaintext) {
      return sealFrame(utf8(plaintext), s.d2m, s.sessionId, 'desktop-to-mobile', 'text', outbound++).toString('base64');
    },
  };
}
