// Minting a pairing: a new device, its link, the QR code and the pasteable code.
// The link carries a device credential, so it is only ever written to an interactive terminal.
import qrcode from 'qrcode-terminal';
import { encodePairingOffer } from './offer.mjs';
import { PAIRING_TTL_MS } from './store.mjs';

/** Renders a QR code as text (small mode: two rows per character). */
export function renderQr(text) {
  return new Promise((resolve) => qrcode.generate(text, { small: true }, resolve));
}

/** Phone apps that speak this pairing format, and the link scheme each one's QR scanner accepts. */
export const PHONE_APPS = { ruflo: { label: 'RuFlo', scheme: 'ruflo' }, orca: { label: 'Orca', scheme: 'orca' } };

/** 'ruflo' | 'orca' | 'both' → the app keys to show a QR code for. */
export function parseAppChoice(choice = 'ruflo') {
  if (choice === 'both') return ['ruflo', 'orca'];
  if (Object.hasOwn(PHONE_APPS, choice)) return [choice];
  throw new Error('--app must be ruflo, orca or both');
}

/**
 * One device, one credential. The pasteable code is the same for every app; only the QR link's
 * scheme differs, because each app's scanner accepts its own scheme alone.
 * @param {{ store: any, endpoint: string, name: string, apps?: string[], scheme?: string, access?: 'read'|'full' }} args
 * @returns {{ deviceId: string, url: string, links: Array<{ app: string, url: string }>, code: string, expiresAt: number }}
 */
export function mintPairing({ store, endpoint, name, apps, scheme, access = 'read' }) {
  const chosen = apps ?? [scheme === 'orca' ? 'orca' : 'ruflo'];
  const { deviceId, deviceToken } = store.mintDevice(name, { access });
  const offer = { endpoint, deviceToken, publicKeyB64: store.hostPublicKeyB64, deviceId };
  const links = chosen.map((app) => ({ app, url: encodePairingOffer({ ...offer, scheme: PHONE_APPS[app].scheme }).url }));
  const { code } = encodePairingOffer({ ...offer, scheme: 'ruflo' });
  return { deviceId, access, url: links[0].url, links, code, expiresAt: Date.now() + PAIRING_TTL_MS };
}

/** Refuses unless both ends of this process are a terminal a person is looking at. */
export function assertInteractive(stdin = process.stdin, stdout = process.stdout) {
  if (!stdin.isTTY || !stdout.isTTY) {
    throw new Error('pairing shows a credential, so it only runs in an interactive terminal (stdin and stdout must be a TTY)');
  }
}

/** The block printed for one pairing: QR, the code to paste, and what to do. */
export async function formatPairing({ url, links = [{ app: 'ruflo', url }], code, deviceId, expiresAt, access = 'read' }, name) {
  const mins = Math.round((expiresAt - Date.now()) / 60000);
  const qrs = [];
  for (const l of links) qrs.push('', `For the ${PHONE_APPS[l.app].label} app:`, await renderQr(l.url));
  const apps = links.map((l) => PHONE_APPS[l.app].label).join(' or ');
  return [
    ...qrs,
    `Scan ${links.length > 1 ? 'the one for your app' : 'this'} with the ${apps} phone app, or paste this code into its pairing screen (either app accepts it):`,
    '',
    code,
    '',
    `Device: ${name} (${deviceId}), ${access === 'full' ? 'FULL ACCESS: it can run terminals and agents on this computer, as you' : 'read-only'}. Unused, it expires in ${mins} minutes.`,
    'This code is a password for your computer. Do not share or screenshot it.',
    '',
  ].join('\n');
}
