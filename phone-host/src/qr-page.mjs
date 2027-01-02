// Shows a pairing to the person at this computer without putting the credential in any program's
// output: a local HTML page (mode 0600) with an SVG QR code per app, opened in the browser, or
// just the file. Used by agents (MCP) and non-interactive callers.
import { execFile } from 'node:child_process';
import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { PHONE_APPS } from './pairing.mjs';

const require = createRequire(import.meta.url);
const QRCode = require('qrcode-terminal/vendor/QRCode/index.js');
const QRErrorCorrectLevel = require('qrcode-terminal/vendor/QRCode/QRErrorCorrectLevel.js');

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** An SVG QR code for `text` (one path, 4-module quiet zone). */
export function qrSvg(text, scale = 6) {
  const qr = new QRCode(-1, QRErrorCorrectLevel.L);
  qr.addData(text);
  qr.make();
  const n = qr.getModuleCount(); const q = 4; const size = (n + q * 2) * scale;
  let d = '';
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) d += `M${(c + q) * scale} ${(r + q) * scale}h${scale}v${scale}h-${scale}z`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" role="img" aria-label="Pairing QR code"><rect width="100%" height="100%" fill="#fff"/><path d="${d}" fill="#000"/></svg>`;
}

/** The page for one pairing (from mintPairing). */
export function pairingPage({ links, code, deviceId, access, expiresAt }, name) {
  const full = access === 'full';
  const cards = links.map((l) => `<section><h2>${esc(PHONE_APPS[l.app].label)} app</h2>${qrSvg(l.url)}</section>`).join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer"><title>Pair a phone</title>
<style>body{font:16px system-ui,sans-serif;margin:24px;background:#fff;color:#111}main{max-width:760px;margin:auto}
.qrs{display:flex;flex-wrap:wrap;gap:24px}section{border:1px solid #ddd;border-radius:12px;padding:12px}h2{font-size:18px;margin:0 0 8px}
code{display:block;word-break:break-all;background:#f4f4f4;padding:12px;border-radius:8px;font-size:12px}.warn{color:#a40000;font-weight:600}</style></head>
<body><main><h1>Pair “${esc(name)}”</h1>
<p class="${full ? 'warn' : ''}">${full ? 'FULL ACCESS: this phone will be able to run terminals and agents on this computer, as you.' : 'Read-only: this phone can see shared workspaces but cannot run anything.'}</p>
<div class="qrs">${cards}</div>
<p>Scan the code for your app, or paste this into its pairing screen (either app accepts it):</p><code>${esc(code)}</code>
<p>Device ${esc(deviceId)}. Unused, it expires at ${esc(new Date(expiresAt).toLocaleTimeString())}. This code is a password for your computer: do not share or screenshot it. Close this page after scanning.</p>
</main></body></html>`;
}

/** Writes the page to <stateDir>/pairing/<deviceId>.html (dir 0700, file 0600). */
export function writePairingPage(stateDir, pairing, name) {
  const dir = join(stateDir, 'pairing');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `${pairing.deviceId}.html`);
  writeFileSync(file, pairingPage(pairing, name), { mode: 0o600 });
  return file;
}

/** Deletes pairing pages older than `maxAgeMs` (they hold credentials). */
export function sweepPairingPages(stateDir, maxAgeMs, now = Date.now()) {
  const dir = join(stateDir, 'pairing');
  let names = [];
  try { names = readdirSync(dir); } catch { return 0; }
  let n = 0;
  for (const f of names) {
    const p = join(dir, f);
    try { if (now - statSync(p).mtimeMs > maxAgeMs) { rmSync(p, { force: true }); n += 1; } } catch { /* gone */ }
  }
  return n;
}

/** Opens a local file in the default browser. Resolves true if an opener was started. */
export function openLocalFile(file) {
  const [cmd, args] = process.platform === 'darwin' ? ['open', [file]]
    : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', file]]
      : ['xdg-open', [file]];
  return new Promise((resolve) => {
    try {
      const child = execFile(cmd, args, { stdio: 'ignore', timeout: 10000 }, () => {});
      child.on('error', () => resolve(false));
      child.on('spawn', () => { child.unref(); resolve(true); });
    } catch { resolve(false); }
  });
}
