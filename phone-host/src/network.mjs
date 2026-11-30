// Which addresses the host may listen on: one private IPv4 address assigned to this computer.
// Never a wildcard, never public, so the host is reachable only over a LAN or a tailnet.
import { networkInterfaces } from 'node:os';

function octets(ip) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return null;
  const o = m.slice(1).map(Number);
  return o.every((n) => n <= 255) ? o : null;
}

/** 10/8, 172.16/12, 192.168/16, 100.64/10 (CGNAT, used by Tailscale) and 127/8. */
export function isPrivateIPv4(ip) {
  const o = octets(ip);
  if (!o) return false;
  const [a, b] = o;
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

/** Private IPv4 addresses on this computer, labelled for the person choosing one. */
export function listPrivateAddresses() {
  const out = [];
  for (const [name, addrs] of Object.entries(networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (a.family !== 'IPv4' || !isPrivateIPv4(a.address)) continue;
      const kind = a.internal ? 'loopback' : a.address.startsWith('100.') ? 'tailnet' : 'lan';
      out.push({ name, address: a.address, kind });
    }
  }
  return out;
}

/** Throws unless `ip` is a private IPv4 address assigned to this computer. */
export function assertBindable(ip) {
  if (!isPrivateIPv4(ip)) throw new Error(`refusing to listen on ${ip}: only a private IPv4 address (LAN, Tailscale or loopback) is allowed`);
  if (!listPrivateAddresses().some((a) => a.address === ip)) throw new Error(`${ip} is not assigned to this computer`);
}

/** A sensible default: the tailnet address if there is one, else the first LAN address. */
export function pickDefaultAddress() {
  const all = listPrivateAddresses();
  return (all.find((a) => a.kind === 'tailnet') ?? all.find((a) => a.kind === 'lan'))?.address ?? null;
}
