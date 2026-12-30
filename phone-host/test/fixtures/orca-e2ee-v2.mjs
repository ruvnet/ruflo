import {createRequire as __cr} from 'node:module';const require=__cr(import.meta.url);

// ../rupro-linux-825934642/src/upstream/orca/src/shared/device-key-proof.ts
import nacl from "tweetnacl";
var DOMAIN = "orca-device-proof/v1";
var TRANSCRIPT_HASH_BYTES = 32;
function encodeDeviceProofMessage(purpose, transcriptHash) {
  if (transcriptHash.length !== TRANSCRIPT_HASH_BYTES) {
    throw new Error("device proof needs a 32-byte transcript hash");
  }
  const prefix = new TextEncoder().encode(`${DOMAIN}\0${purpose}\0`);
  const message = new Uint8Array(prefix.length + transcriptHash.length);
  message.set(prefix);
  message.set(transcriptHash, prefix.length);
  return message;
}

// ../rupro-linux-825934642/src/upstream/orca/src/shared/mobile-e2ee-v2-contract.ts
var MOBILE_E2EE_V2_PROTOCOL = "orca-mobile-e2ee";
var MOBILE_E2EE_V2_TRANSCRIPT_DOMAIN = "orca-mobile-e2ee/v2/transcript";
var BASE64URL_16_PATTERN = /^[A-Za-z0-9_-]{16}$/;
function validateMobileE2EEV2Handshake(helloValue, readyValue) {
  if (!isExactRecord(helloValue, [
    "type",
    "v",
    "clientPublicKeyB64",
    "clientNonceB64",
    "capabilities",
    "context"
  ])) {
    return null;
  }
  if (!isExactRecord(readyValue, [
    "type",
    "v",
    "desktopPublicKeyB64",
    "clientNonceB64",
    "desktopNonceB64",
    "selection",
    "context"
  ])) {
    return null;
  }
  if (helloValue.type !== "e2ee_hello" || helloValue.v !== 2) {
    return null;
  }
  if (readyValue.type !== "e2ee_ready" || readyValue.v !== 2) {
    return null;
  }
  if (!hasExactCapabilities(helloValue.capabilities) || !hasExactSelection(readyValue.selection)) {
    return null;
  }
  const helloContext = parseContext(helloValue.context);
  const readyContext = parseContext(readyValue.context);
  if (!helloContext || !readyContext || !contextsEqual(helloContext, readyContext)) {
    return null;
  }
  if (readyValue.clientNonceB64 !== helloValue.clientNonceB64) {
    return null;
  }
  const clientPublicKey = decodeCanonicalBase64Bytes(helloValue.clientPublicKeyB64, 32);
  const desktopPublicKey = decodeCanonicalBase64Bytes(readyValue.desktopPublicKeyB64, 32);
  const clientNonce = decodeCanonicalBase64Bytes(helloValue.clientNonceB64, 32);
  const desktopNonce = decodeCanonicalBase64Bytes(readyValue.desktopNonceB64, 32);
  if (!clientPublicKey || !desktopPublicKey || !clientNonce || !desktopNonce) {
    return null;
  }
  return {
    hello: helloValue,
    ready: readyValue,
    clientPublicKey,
    desktopPublicKey,
    clientNonce,
    desktopNonce
  };
}
function encodeMobileE2EEV2Transcript(handshake) {
  const { hello, ready } = handshake;
  const fields = [
    ["domain", utf8(MOBILE_E2EE_V2_TRANSCRIPT_DOMAIN)],
    ["mobile-to-desktop.type", utf8(hello.type)],
    ["mobile-to-desktop.version", uint32(hello.v)],
    ["mobile-to-desktop.client-public-key", handshake.clientPublicKey],
    ["mobile-to-desktop.client-nonce", handshake.clientNonce],
    ["mobile-to-desktop.capabilities.framing", encodeNumberList(hello.capabilities.framing)],
    [
      "mobile-to-desktop.capabilities.payload-kinds",
      encodeStringList(hello.capabilities.payloadKinds)
    ],
    ["mobile-to-desktop.context.protocol", utf8(hello.context.protocol)],
    ["mobile-to-desktop.context.initiator", utf8(hello.context.initiator)],
    ["mobile-to-desktop.context.responder", utf8(hello.context.responder)],
    ["mobile-to-desktop.context.transport", utf8(hello.context.transport)],
    ["mobile-to-desktop.context.relay-host-id", utf8(hello.context.relayHostId ?? "")],
    ["desktop-to-mobile.type", utf8(ready.type)],
    ["desktop-to-mobile.version", uint32(ready.v)],
    ["desktop-to-mobile.desktop-public-key", handshake.desktopPublicKey],
    ["desktop-to-mobile.client-nonce-echo", handshake.clientNonce],
    ["desktop-to-mobile.desktop-nonce", handshake.desktopNonce],
    ["desktop-to-mobile.selection.framing", uint32(ready.selection.framing)],
    ["desktop-to-mobile.selection.payload-kinds", encodeStringList(ready.selection.payloadKinds)],
    ["desktop-to-mobile.context.protocol", utf8(ready.context.protocol)],
    ["desktop-to-mobile.context.initiator", utf8(ready.context.initiator)],
    ["desktop-to-mobile.context.responder", utf8(ready.context.responder)],
    ["desktop-to-mobile.context.transport", utf8(ready.context.transport)],
    ["desktop-to-mobile.context.relay-host-id", utf8(ready.context.relayHostId ?? "")]
  ];
  return concatBytes(
    fields.map(
      ([name, value]) => concatBytes([uint32(utf8(name).length), utf8(name), uint32(value.length), value])
    )
  );
}
function parseContext(value) {
  if (!isRecord(value)) {
    return null;
  }
  const transport = value.transport;
  const keys = transport === "relay" ? ["protocol", "initiator", "responder", "transport", "relayHostId"] : ["protocol", "initiator", "responder", "transport"];
  if (!isExactRecord(value, keys)) {
    return null;
  }
  if (value.protocol !== MOBILE_E2EE_V2_PROTOCOL || value.initiator !== "mobile" || value.responder !== "desktop" || transport !== "direct" && transport !== "relay") {
    return null;
  }
  if (transport === "relay" && (typeof value.relayHostId !== "string" || !BASE64URL_16_PATTERN.test(value.relayHostId))) {
    return null;
  }
  return value;
}
function hasExactCapabilities(value) {
  return isExactRecord(value, ["framing", "payloadKinds"]) && Array.isArray(value.framing) && value.framing.length === 1 && value.framing[0] === 2 && Array.isArray(value.payloadKinds) && value.payloadKinds.length === 2 && value.payloadKinds[0] === "text" && value.payloadKinds[1] === "binary";
}
function hasExactSelection(value) {
  return isExactRecord(value, ["framing", "payloadKinds"]) && value.framing === 2 && Array.isArray(value.payloadKinds) && value.payloadKinds.length === 2 && value.payloadKinds[0] === "text" && value.payloadKinds[1] === "binary";
}
function contextsEqual(left, right) {
  return left.protocol === right.protocol && left.initiator === right.initiator && left.responder === right.responder && left.transport === right.transport && left.relayHostId === right.relayHostId;
}
function decodeCanonicalBase64Bytes(value, length) {
  if (typeof value !== "string" || value.length !== Math.ceil(length / 3) * 4 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    return null;
  }
  try {
    const binary = atob(value);
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    return bytes.length === length && encodeBase64(bytes) === value ? bytes : null;
  } catch {
    return null;
  }
}
function encodeBase64(bytes) {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}
function encodeNumberList(values) {
  return concatBytes([uint32(values.length), ...values.map(uint32)]);
}
function encodeStringList(values) {
  return concatBytes([
    uint32(values.length),
    ...values.map((value) => {
      const bytes = utf8(value);
      return concatBytes([uint32(bytes.length), bytes]);
    })
  ]);
}
function uint32(value) {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value, false);
  return bytes;
}
function utf8(value) {
  return new TextEncoder().encode(value);
}
function concatBytes(parts) {
  const result = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isExactRecord(value, keys) {
  if (!isRecord(value)) {
    return false;
  }
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

// ../rupro-linux-825934642/src/upstream/orca/src/shared/mobile-e2ee-v2-framing.ts
import nacl2 from "tweetnacl";
var NONCE_LENGTH = 24;
var SESSION_ID_LENGTH = 32;
var HEADER_LENGTH = SESSION_ID_LENGTH + 1 + 1 + 8;
var FRAME_VERSION = 2;
var MAX_COUNTER = (1n << 64n) - 1n;
function sealMobileE2EEV2Frame(args) {
  validateFrameInputs(args.key, args.sessionId, args.counter);
  const header = encodeHeader(args);
  const nonce = encodeNonce(args);
  const plaintext = concatBytes2([header, args.payload]);
  const ciphertext = nacl2.secretbox(plaintext, nonce, args.key);
  return concatBytes2([nonce, ciphertext]);
}
function openMobileE2EEV2Frame(args) {
  validateFrameInputs(args.key, args.sessionId, args.expectedCounter);
  if (args.frame.length < NONCE_LENGTH + nacl2.secretbox.overheadLength + HEADER_LENGTH) {
    return null;
  }
  const expected = {
    sessionId: args.sessionId,
    direction: args.direction,
    payloadKind: args.payloadKind,
    counter: args.expectedCounter
  };
  const nonce = encodeNonce(expected);
  if (!equalBytes(args.frame.subarray(0, NONCE_LENGTH), nonce)) {
    return null;
  }
  const plaintext = nacl2.secretbox.open(args.frame.subarray(NONCE_LENGTH), nonce, args.key);
  if (!plaintext) {
    return null;
  }
  const header = encodeHeader(expected);
  if (!equalBytes(plaintext.subarray(0, HEADER_LENGTH), header)) {
    return null;
  }
  return plaintext.slice(HEADER_LENGTH);
}
function encodeHeader(args) {
  const header = new Uint8Array(HEADER_LENGTH);
  header.set(args.sessionId, 0);
  header[SESSION_ID_LENGTH] = directionByte(args.direction);
  header[SESSION_ID_LENGTH + 1] = payloadKindByte(args.payloadKind);
  writeUint64(header, SESSION_ID_LENGTH + 2, args.counter);
  return header;
}
function encodeNonce(args) {
  const nonce = new Uint8Array(NONCE_LENGTH);
  nonce.set(args.sessionId.subarray(0, 12), 0);
  nonce[12] = FRAME_VERSION;
  nonce[13] = directionByte(args.direction);
  nonce[14] = payloadKindByte(args.payloadKind);
  nonce[15] = 0;
  writeUint64(nonce, 16, args.counter);
  return nonce;
}
function directionByte(direction) {
  return direction === "mobile-to-desktop" ? 0 : 1;
}
function payloadKindByte(kind) {
  return kind === "text" ? 0 : 1;
}
function validateFrameInputs(key, sessionId, counter) {
  if (key.length !== nacl2.secretbox.keyLength) {
    throw new Error(`Invalid E2EE v2 key length: ${key.length}`);
  }
  if (sessionId.length !== SESSION_ID_LENGTH) {
    throw new Error(`Invalid E2EE v2 session ID length: ${sessionId.length}`);
  }
  if (counter < 0n || counter > MAX_COUNTER) {
    throw new Error(`Invalid E2EE v2 counter: ${counter}`);
  }
}
function writeUint64(target, offset, value) {
  let remaining = value;
  for (let index = 7; index >= 0; index--) {
    target[offset + index] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
}
function concatBytes2(parts) {
  const result = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}
function equalBytes(left, right) {
  if (left.length !== right.length) {
    return false;
  }
  let difference = 0;
  for (let index = 0; index < left.length; index++) {
    difference |= left[index] ^ right[index];
  }
  return difference === 0;
}

// ../rupro-linux-825934642/src/upstream/orca/src/shared/paired-e2ee-v2-client-session.ts
var PairedE2EEV2ClientSession = class _PairedE2EEV2ClientSession {
  constructor(primitives, clientSecretKey, pinnedDesktopPublicKey, hello) {
    this.primitives = primitives;
    this.clientSecretKey = clientSecretKey;
    this.pinnedDesktopPublicKey = pinnedDesktopPublicKey;
    this.hello = hello;
  }
  primitives;
  clientSecretKey;
  pinnedDesktopPublicKey;
  hello;
  inboundCounter = 0n;
  outboundCounter = 0n;
  schedule = null;
  transcriptHashB64Value = null;
  static create(args) {
    const { primitives } = args;
    const keyPair = args.clientKeyPair ?? primitives.generateKeyPair();
    const clientNonce = args.clientNonce ?? primitives.randomBytes(32);
    if (clientNonce.length !== 32) {
      throw new Error(`Invalid client nonce length: ${clientNonce.length}`);
    }
    return new _PairedE2EEV2ClientSession(
      primitives,
      keyPair.secretKey,
      primitives.publicKeyFromBase64(args.desktopPublicKeyB64),
      {
        type: "e2ee_hello",
        v: 2,
        clientPublicKeyB64: primitives.publicKeyToBase64(keyPair.publicKey),
        clientNonceB64: primitives.encodeBase64(clientNonce),
        capabilities: { framing: [2], payloadKinds: ["text", "binary"] },
        context: {
          protocol: "orca-mobile-e2ee",
          initiator: "mobile",
          responder: "desktop",
          transport: args.transport,
          ...args.relayHostId ? { relayHostId: args.relayHostId } : {}
        }
      }
    );
  }
  acceptReady(ready) {
    const handshake = validateMobileE2EEV2Handshake(this.hello, ready);
    if (!handshake || !equalBytes2(handshake.desktopPublicKey, this.pinnedDesktopPublicKey)) {
      return false;
    }
    this.schedule = this.primitives.deriveV2KeySchedule({
      sharedSecret: this.primitives.deriveSharedKey(
        this.clientSecretKey,
        this.pinnedDesktopPublicKey
      ),
      transcript: encodeMobileE2EEV2Transcript(handshake),
      clientNonce: handshake.clientNonce,
      desktopNonce: handshake.desktopNonce
    });
    this.transcriptHashB64Value = this.primitives.encodeBase64(this.schedule.transcriptHash);
    return true;
  }
  get isReady() {
    return this.transcriptHashB64Value !== null;
  }
  get transcriptHashB64() {
    if (!this.transcriptHashB64Value) {
      throw new Error("E2EE v2 ready has not been accepted");
    }
    return this.transcriptHashB64Value;
  }
  openText(frameB64) {
    const frame = this.decodeCanonicalBase64(frameB64);
    if (!frame) {
      return null;
    }
    const plaintext = this.open(frame, "text");
    return plaintext ? new TextDecoder().decode(plaintext) : null;
  }
  openBinary(frame) {
    return this.open(frame, "binary");
  }
  sealText(plaintext) {
    return this.primitives.encodeBase64(this.seal(new TextEncoder().encode(plaintext), "text"));
  }
  sealBinary(plaintext) {
    return this.seal(plaintext, "binary");
  }
  open(frame, payloadKind) {
    if (!this.schedule) {
      return null;
    }
    const plaintext = openMobileE2EEV2Frame({
      frame,
      key: this.schedule.desktopToMobileKey,
      sessionId: this.schedule.sessionId,
      direction: "desktop-to-mobile",
      payloadKind,
      expectedCounter: this.inboundCounter
    });
    if (plaintext) {
      this.inboundCounter++;
    }
    return plaintext;
  }
  seal(plaintext, payloadKind) {
    if (!this.schedule) {
      throw new Error("E2EE v2 ready has not been accepted");
    }
    const frame = sealMobileE2EEV2Frame({
      payload: plaintext,
      key: this.schedule.mobileToDesktopKey,
      sessionId: this.schedule.sessionId,
      direction: "mobile-to-desktop",
      payloadKind,
      counter: this.outboundCounter
    });
    this.outboundCounter++;
    return frame;
  }
  decodeCanonicalBase64(value) {
    try {
      const bytes = this.primitives.decodeBase64(value);
      return this.primitives.encodeBase64(bytes) === value ? bytes : null;
    } catch {
      return null;
    }
  }
};
function equalBytes2(left, right) {
  if (left.length !== right.length) {
    return false;
  }
  let difference = 0;
  for (let index = 0; index < left.length; index++) {
    difference |= left[index] ^ right[index];
  }
  return difference === 0;
}

// ../rupro-linux-825934642/src/upstream/orca/src/shared/paired-e2ee-client-handshake.ts
var PairedE2EEDowngradeError = class extends Error {
  constructor(stage) {
    super(`host is latched to E2EE v2; refusing legacy ${stage}`);
  }
};
function createPairedE2EEClientHandshake(args) {
  return args.framing === "v2" ? createV2Handshake(args) : createLegacyHandshake(args);
}
function createLegacyHandshake(args) {
  const { primitives } = args;
  const parseJson = args.parseJson ?? JSON.parse;
  const serializeJson = args.serializeJson ?? JSON.stringify;
  const mayUseLegacy = () => args.legacyGate?.mayUseLegacy() ?? true;
  const keyPair = args.clientKeyPair ?? primitives.generateKeyPair();
  const channel = createPairedE2EELegacyChannel(
    primitives,
    primitives.deriveSharedKey(
      keyPair.secretKey,
      primitives.publicKeyFromBase64(args.hostPublicKeyB64)
    )
  );
  return {
    framing: "legacy",
    channel,
    helloText: () => {
      if (!mayUseLegacy()) {
        throw new PairedE2EEDowngradeError("hello");
      }
      return JSON.stringify({
        type: "e2ee_hello",
        publicKeyB64: primitives.publicKeyToBase64(keyPair.publicKey)
      });
    },
    acceptReadyText: (frame) => {
      const ready = parseJsonOrUndefined(frame, parseJson);
      if (ready === void 0) {
        return "invalid";
      }
      if (readStringField(ready, "type") !== "e2ee_ready") {
        return "unexpected";
      }
      return mayUseLegacy() ? "accepted" : "downgrade_refused";
    },
    transcriptHashB64: () => null,
    sealAuth: async (credential, options) => {
      if (credential.kind !== "token") {
        throw new Error("device-key credentials need E2EE v2");
      }
      if (!mayUseLegacy()) {
        throw new PairedE2EEDowngradeError("auth");
      }
      return channel.sealText(
        serializeJson({
          type: "e2ee_auth",
          deviceToken: credential.deviceToken,
          ...options?.clientCapabilities ? { clientCapabilities: options.clientCapabilities } : {}
        })
      );
    },
    classifyAuthReply: (plaintext) => {
      const reply = parseJsonOrUndefined(plaintext, parseJson);
      if (reply === void 0) {
        return { kind: "invalid" };
      }
      const type = readStringField(reply, "type");
      return type === "e2ee_authenticated" ? { kind: "authenticated" } : rejectedReply(reply);
    }
  };
}
function createPairedE2EELegacyChannel(primitives, sharedKey) {
  return {
    sealText: (plaintext) => primitives.sealLegacyText(plaintext, sharedKey),
    openText: (frame) => primitives.openLegacyText(frame, sharedKey),
    sealBinary: (plaintext) => primitives.sealLegacyBinary(plaintext, sharedKey),
    openBinary: (frame) => primitives.openLegacyBinary(frame, sharedKey)
  };
}
function createV2Handshake(args) {
  const parseJson = args.parseJson ?? JSON.parse;
  const serializeJson = args.serializeJson ?? JSON.stringify;
  if (!args.transport) {
    throw new Error("E2EE v2 handshake requires a transport context");
  }
  const session = PairedE2EEV2ClientSession.create({
    primitives: args.primitives,
    desktopPublicKeyB64: args.hostPublicKeyB64,
    transport: args.transport,
    relayHostId: args.relayHostId,
    clientKeyPair: args.clientKeyPair,
    clientNonce: args.clientNonce
  });
  return {
    framing: "v2",
    channel: session,
    helloText: () => JSON.stringify(session.hello),
    acceptReadyText: (frame) => {
      const ready = parseJsonOrUndefined(frame, parseJson);
      if (ready === void 0) {
        return "invalid";
      }
      return session.acceptReady(ready) ? "accepted" : "unexpected";
    },
    transcriptHashB64: () => session.isReady ? session.transcriptHashB64 : null,
    sealAuth: async (credential, options) => {
      const transcriptHashB64 = session.transcriptHashB64;
      if (credential.kind === "token") {
        return session.sealText(
          serializeJson(pairedE2EEV2TokenAuth(transcriptHashB64, credential.deviceToken))
        );
      }
      const signature = await credential.sign(
        encodeDeviceProofMessage("auth", args.primitives.decodeBase64(transcriptHashB64))
      );
      return session.sealText(
        serializeJson({
          type: "e2ee_auth",
          v: 2,
          transcriptHashB64,
          deviceId: credential.deviceId,
          deviceProofB64: args.primitives.encodeBase64(signature),
          ...options?.clientCapabilities ? { clientCapabilities: options.clientCapabilities } : {}
        })
      );
    },
    classifyAuthReply: (plaintext) => {
      const reply = parseJsonOrUndefined(plaintext, parseJson);
      return reply === void 0 ? { kind: "invalid" } : classifyPairedE2EEV2AuthReply(reply, session.transcriptHashB64);
    }
  };
}
function pairedE2EEV2TokenAuth(transcriptHashB64, deviceToken) {
  return { type: "e2ee_auth", v: 2, transcriptHashB64, deviceToken };
}
function classifyPairedE2EEV2AuthReply(reply, transcriptHashB64) {
  const authenticated = isRecord2(reply) && Object.keys(reply).sort().join(",") === "transcriptHashB64,type,v" && reply.type === "e2ee_authenticated" && reply.v === 2 && reply.transcriptHashB64 === transcriptHashB64;
  return authenticated ? { kind: "authenticated" } : rejectedReply(reply);
}
function parseJsonOrUndefined(text, parseJson) {
  try {
    return parseJson(text);
  } catch {
    return void 0;
  }
}
function isRecord2(value) {
  return typeof value === "object" && value !== null;
}
function readStringField(value, field) {
  if (!isRecord2(value)) {
    return null;
  }
  const fieldValue = value[field];
  return typeof fieldValue === "string" ? fieldValue : null;
}
function rejectedReply(reply) {
  const errorDeviceId = isRecord2(reply) ? readStringField(reply.error, "deviceId") : null;
  return {
    kind: "rejected",
    type: readStringField(reply, "type"),
    errorCode: readErrorCode(reply),
    ...errorDeviceId ? { errorDeviceId } : {}
  };
}
function readErrorCode(value) {
  return isRecord2(value) ? readStringField(value.error, "code") : null;
}

// ../rupro-linux-825934642/src/upstream/orca/src/shared/paired-e2ee-node-primitives.ts
import nacl4 from "tweetnacl";

// ../rupro-linux-825934642/src/upstream/orca/src/shared/e2ee-crypto.ts
import nacl3 from "tweetnacl";
var MAX_E2EE_TEXT_PLAINTEXT_BYTES = 4 * 1024 * 1024;
var LEGACY_E2EE_FRAME_OVERHEAD_BYTES = nacl3.box.nonceLength + nacl3.box.overheadLength;
var MAX_E2EE_ENCRYPTED_BASE64_CHARACTERS = Math.ceil((MAX_E2EE_TEXT_PLAINTEXT_BYTES + LEGACY_E2EE_FRAME_OVERHEAD_BYTES) / 3) * 4;
function generateKeyPair() {
  return nacl3.box.keyPair();
}
function deriveSharedKey(ourSecretKey, peerPublicKey) {
  return nacl3.box.before(peerPublicKey, ourSecretKey);
}
function publicKeyFromBase64(b64) {
  if (b64.length > 44) {
    throw new Error("Invalid public key: encoded value is too large");
  }
  const key = Uint8Array.from(Buffer.from(b64, "base64"));
  if (key.length !== 32) {
    throw new Error(`Invalid public key: expected 32 bytes, got ${key.length}`);
  }
  return key;
}
function publicKeyToBase64(key) {
  return Buffer.from(key).toString("base64");
}
function encrypt(plaintext, sharedKey) {
  const messageBytes = new TextEncoder().encode(plaintext);
  return Buffer.from(encryptBytes(messageBytes, sharedKey)).toString("base64");
}
function decrypt(encrypted, sharedKey) {
  if (encrypted.length > MAX_E2EE_ENCRYPTED_BASE64_CHARACTERS) {
    return null;
  }
  const bundle = Uint8Array.from(Buffer.from(encrypted, "base64"));
  const plaintext = decryptBytes(bundle, sharedKey);
  return plaintext ? new TextDecoder().decode(plaintext) : null;
}
function encryptBytes(plaintext, sharedKey) {
  const nonce = nacl3.randomBytes(nacl3.box.nonceLength);
  const ciphertext = nacl3.box.after(plaintext, nonce, sharedKey);
  const bundle = new Uint8Array(nonce.length + ciphertext.length);
  bundle.set(nonce);
  bundle.set(ciphertext, nonce.length);
  return bundle;
}
function decryptBytes(bundle, sharedKey) {
  if (bundle.length < nacl3.box.nonceLength + nacl3.box.overheadLength) {
    return null;
  }
  const nonce = bundle.slice(0, nacl3.box.nonceLength);
  const ciphertext = bundle.slice(nacl3.box.nonceLength);
  const plaintext = nacl3.box.open.after(ciphertext, nonce, sharedKey);
  if (!plaintext) {
    return null;
  }
  return plaintext;
}

// ../rupro-linux-825934642/src/upstream/orca/src/shared/mobile-e2ee-v2-node-key-schedule.ts
import { createHash, hkdfSync } from "node:crypto";
var SALT_LABEL = new TextEncoder().encode("orca-mobile-e2ee/v2/salt\0");
var INFO_LABEL = new TextEncoder().encode("orca-mobile-e2ee/v2/session\0");
function deriveMobileE2EEV2KeySchedule(args) {
  requireLength(args.sharedSecret, 32, "shared secret");
  requireLength(args.clientNonce, 32, "client nonce");
  requireLength(args.desktopNonce, 32, "desktop nonce");
  const transcriptHash = sha256(args.transcript);
  const salt = sha256(concatBytes3([SALT_LABEL, args.clientNonce, args.desktopNonce]));
  const info = concatBytes3([INFO_LABEL, transcriptHash]);
  const expanded = new Uint8Array(hkdfSync("sha256", args.sharedSecret, salt, info, 96));
  return {
    mobileToDesktopKey: expanded.slice(0, 32),
    desktopToMobileKey: expanded.slice(32, 64),
    sessionId: expanded.slice(64, 96),
    transcriptHash
  };
}
function sha256(bytes) {
  return new Uint8Array(createHash("sha256").update(bytes).digest());
}
function concatBytes3(parts) {
  const result = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}
function requireLength(bytes, expected, label) {
  if (bytes.length !== expected) {
    throw new Error(`Invalid ${label}: expected ${expected} bytes, got ${bytes.length}`);
  }
}

// ../rupro-linux-825934642/src/upstream/orca/src/shared/paired-e2ee-node-primitives.ts
var NODE_PAIRED_E2EE_PRIMITIVES = {
  generateKeyPair,
  deriveSharedKey,
  randomBytes: (length) => nacl4.randomBytes(length),
  encodeBase64: (bytes) => Buffer.from(bytes).toString("base64"),
  decodeBase64: (value) => Uint8Array.from(Buffer.from(value, "base64")),
  publicKeyFromBase64,
  publicKeyToBase64,
  sealLegacyText: encrypt,
  openLegacyText: decrypt,
  sealLegacyBinary: encryptBytes,
  openLegacyBinary: decryptBytes,
  deriveV2KeySchedule: deriveMobileE2EEV2KeySchedule
};
export {
  NODE_PAIRED_E2EE_PRIMITIVES,
  createPairedE2EEClientHandshake
};
