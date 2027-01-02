// Which addresses the host may listen on: one private IPv4 address assigned to this computer.
// Never a wildcard, never public, so the host is reachable only over a LAN or a tailnet.
import { execFileSync } from 'node:child_process';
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

function run(cmd, args) {
  try { return execFileSync(cmd, args, { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return ''; }
}

/**
 * The address this computer sends LAN traffic from: the default route's source address. An
 * interface can carry aliases, and os.networkInterfaces() may list one before the primary address
 * (seen on macOS Wi-Fi). Only reads the routing table; nothing is sent. Null when it can't tell.
 */
export function primaryRouteAddress({ platform = process.platform, exec = run } = {}) {
  if (platform === 'linux') {
    return /\bsrc (\d+\.\d+\.\d+\.\d+)/.exec(exec('ip', ['-4', 'route', 'get', '1.1.1.1']))?.[1] ?? null;
  }
  if (platform === 'darwin') {
    const iface = /interface:\s*(\S+)/.exec(exec('route', ['-n', 'get', 'default']))?.[1];
    if (!iface || !/^[A-Za-z0-9.]+$/.test(iface)) return null;
    return exec('ipconfig', ['getifaddr', iface]).trim() || null;
  }
  return null;
}

/**
 * A sensible default: the tailnet address if there is one, else the default route's LAN address,
 * else the first LAN address.
 */
export function pickDefaultAddress({ addresses = listPrivateAddresses(), primary = primaryRouteAddress } = {}) {
  const tailnet = addresses.find((a) => a.kind === 'tailnet');
  if (tailnet) return tailnet.address;
  const lan = addresses.filter((a) => a.kind === 'lan');
  const routed = lan.length > 1 ? primary() : null;
  return (lan.find((a) => a.address === routed) ?? lan[0])?.address ?? null;
}
