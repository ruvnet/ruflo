// The address a per-client limit is keyed on, taken from the TRUSTED end of the forwarding chain.
//
// Cloud Run's frontend APPENDS the connecting client's address to whatever X-Forwarded-For the caller
// sent, so the LEFTMOST entry is attacker-controlled: a caller who sends a different one with every
// request gets a fresh bucket each time, and the limit never applies. The RIGHTMOST entry is the one the
// platform wrote. Behind further proxies you own (a load balancer), set CGF_PROXY_HOPS to how many of
// them there are, and the address is read that many entries further left.
//
// IPv6 clients are grouped by /64 so rotating the interface identifier does not buy a fresh bucket.
import { isIP } from 'node:net';

const MAX_HEADER = 1024;

export function proxyHops(env = process.env) {
  const n = Number(env.CGF_PROXY_HOPS ?? 0);
  return Number.isInteger(n) && n >= 0 && n <= 3 ? n : 0;
}

function canonical(address) {
  if (address.startsWith('::ffff:') && isIP(address.slice(7)) === 4) return address.slice(7);
  if (isIP(address) === 6) {
    const text = new URL(`http://[${address}]/`).hostname.slice(1, -1);
    const [left, right = ''] = text.split('::');
    const a = left ? left.split(':') : [], b = right ? right.split(':') : [];
    return [...a, ...Array(8 - a.length - b.length).fill('0'), ...b].slice(0, 4).join(':') + '::/64';
  }
  return address;
}

/** The rate-limit key for a request: always a string, `'unknown'` only when no address can be read at all. */
export function clientKey(req, hops = proxyHops()) {
  const header = req.headers?.['x-forwarded-for'];
  const raw = Array.isArray(header) ? header.join(',') : typeof header === 'string' ? header : '';
  const chain = raw.length > 0 && raw.length <= MAX_HEADER ? raw.split(',').map((s) => s.trim()).filter(Boolean) : [];
  const forwarded = chain[chain.length - 1 - hops];
  const socket = req.socket?.remoteAddress;
  const address = forwarded && isIP(forwarded) ? forwarded : socket && isIP(socket) ? socket : undefined;
  return address ? canonical(address) : 'unknown';
}
