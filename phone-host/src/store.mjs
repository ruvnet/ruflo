// Host key and paired-device registry, kept in one state directory at mode 0700/0600.
// Device tokens are never stored: only their SHA-256, compared in constant time.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import nacl from 'tweetnacl';

/** An unused pairing is dropped after this long. */
export const PAIRING_TTL_MS = 10 * 60 * 1000;
const MAX_DEVICES = 32;
const MAX_NAME = 64;

export function defaultStateDir() {
  const base = process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state');
  return join(base, 'ruflo', 'phone-host');
}

function ensurePrivateDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink()) throw new Error(`state dir is not a plain directory: ${dir}`);
  if (process.platform !== 'win32') {
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) throw new Error(`state dir is owned by another user: ${dir}`);
    if (st.mode & 0o077) chmodSync(dir, 0o700);
  }
}

function writePrivateJson(file, value) {
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600, flag: 'wx' });
  renameSync(tmp, file);
}

function readJson(file, fallback) {
  if (!existsSync(file)) return fallback;
  const st = lstatSync(file);
  if (!st.isFile() || st.isSymbolicLink()) throw new Error(`refusing non-regular file: ${file}`);
  if (process.platform !== 'win32' && (st.mode & 0o077)) throw new Error(`${file} is readable by other users; fix with chmod 600`);
  return JSON.parse(readFileSync(file, 'utf8'));
}

const hashToken = (token) => createHash('sha256').update(token, 'utf8').digest();
const b64url = (buf) => buf.toString('base64url');

/** Strip control characters and bound the length of a device name a person typed. */
export function cleanDeviceName(name) {
  const cleaned = String(name ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim().slice(0, MAX_NAME);
  return cleaned || 'Phone';
}

/**
 * @param {{ dir?: string, now?: () => number }} [options]
 */
export function openStore({ dir = defaultStateDir(), now = () => Date.now() } = {}) {
  ensurePrivateDir(dir);
  const keyFile = join(dir, 'host-key.json');
  const devicesFile = join(dir, 'devices.json');

  let key = readJson(keyFile, null);
  if (!key) {
    const kp = nacl.box.keyPair();
    key = { v: 1, secretKeyB64: Buffer.from(kp.secretKey).toString('base64') };
    writePrivateJson(keyFile, key);
  }
  const secretKey = Buffer.from(key.secretKeyB64, 'base64');
  if (secretKey.length !== 32) throw new Error('host key is corrupt');
  const publicKeyB64 = Buffer.from(nacl.box.keyPair.fromSecretKey(secretKey).publicKey).toString('base64');

  /** @type {{deviceId:string,name:string,tokenHashB64:string,createdAt:number,lastSeenAt:number|null,pendingUntil:number|null}[]} */
  let devices = [];
  let loadedMtime = -1;
  // Why re-read: `ruflo-phone revoke` in another terminal edits the file while a host is serving.
  function refresh() {
    const m = existsSync(devicesFile) ? statSync(devicesFile).mtimeMs : 0;
    if (m === loadedMtime) return;
    devices = readJson(devicesFile, { v: 1, devices: [] }).devices ?? [];
    loadedMtime = m;
  }
  const save = () => { writePrivateJson(devicesFile, { v: 1, devices }); loadedMtime = statSync(devicesFile).mtimeMs; };
  refresh();

  function prune() {
    refresh();
    const t = now();
    const before = devices.length;
    devices = devices.filter((d) => d.pendingUntil === null || d.pendingUntil > t);
    if (devices.length !== before) save();
  }

  return {
    dir,
    hostSecretKey: secretKey,
    hostPublicKeyB64: publicKeyB64,

    /**
     * Mint a device and its one-time-shown token. The token exists only in the returned object.
     * `access` is fixed at pairing: 'read' (the default) or 'full' (terminals and agents).
     */
    mintDevice(name, { access = 'read' } = {}) {
      if (access !== 'read' && access !== 'full') throw new Error('access must be read or full');
      prune();
      if (devices.length >= MAX_DEVICES) throw new Error(`too many devices (${MAX_DEVICES}); revoke one first`);
      const deviceId = `dev_${b64url(randomBytes(12))}`;
      const deviceToken = b64url(randomBytes(32));
      devices.push({ deviceId, name: cleanDeviceName(name), tokenHashB64: hashToken(deviceToken).toString('base64'), access, createdAt: now(), lastSeenAt: null, pendingUntil: now() + PAIRING_TTL_MS });
      save();
      return { deviceId, deviceToken };
    },

    /** The device a presented token belongs to, or null. Marks a pending pairing as used. */
    authenticate(token) {
      if (typeof token !== 'string' || token.length === 0 || token.length > 512) return null;
      prune();
      const h = hashToken(token);
      const d = devices.find((x) => timingSafeEqual(Buffer.from(x.tokenHashB64, 'base64'), h));
      if (!d) return null;
      d.lastSeenAt = now();
      d.pendingUntil = null;
      save();
      return { deviceId: d.deviceId, name: d.name, access: d.access === 'full' ? 'full' : 'read' };
    },

    /** Whether a device is still paired (checked again before every request). */
    isPaired(deviceId) { refresh(); return devices.some((d) => d.deviceId === deviceId && (d.pendingUntil === null || d.pendingUntil > now())); },

    /** The device's access level, re-read before every request; null once it is unpaired. */
    accessOf(deviceId) {
      refresh();
      const d = devices.find((x) => x.deviceId === deviceId && (x.pendingUntil === null || x.pendingUntil > now()));
      return d ? (d.access === 'full' ? 'full' : 'read') : null;
    },

    list() {
      prune();
      return devices.map(({ deviceId, name, access, createdAt, lastSeenAt, pendingUntil }) => ({ deviceId, name, access: access === 'full' ? 'full' : 'read', createdAt, lastSeenAt, pending: pendingUntil !== null }));
    },

    revoke(deviceId) {
      refresh();
      const before = devices.length;
      devices = devices.filter((d) => d.deviceId !== deviceId);
      if (devices.length === before) return false;
      save();
      return true;
    },
  };
}
