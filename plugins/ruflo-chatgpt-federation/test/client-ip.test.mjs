import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clientKey, proxyHops } from '../src/client-ip.mjs';
import { rateLimited, _resetRateLimit } from '../src/server.mjs';

const req = (xff, remoteAddress = '169.254.8.1') => ({ headers: xff === undefined ? {} : { 'x-forwarded-for': xff }, socket: { remoteAddress } });
const MIN = 60_000;

test('the key is the entry the platform appended, not the one the caller sent first', () => {
  assert.equal(clientKey(req('198.51.100.1, 203.0.113.7')), '203.0.113.7');
  assert.equal(clientKey(req('203.0.113.7')), '203.0.113.7');
  assert.equal(clientKey(req('1.1.1.1, 2.2.2.2, 3.3.3.3, 203.0.113.7')), '203.0.113.7');
});

test('rotating a leading X-Forwarded-For entry does not refill the bucket', () => {
  _resetRateLimit();
  const now = 1_800_000_000_000;
  let refused = 0;
  for (let i = 0; i < 200; i++) if (rateLimited(req(`10.9.${i >> 8}.${i & 255}, 203.0.113.7`), 60, now)) refused++;
  assert.equal(refused, 140, '60 allowed, the other 140 refused, whatever was spoofed in front');
});

test('proxy hops move the trusted entry left, and a chain shorter than that falls back to the socket', () => {
  assert.equal(clientKey(req('9.9.9.9, 203.0.113.7, 35.191.0.1'), 1), '203.0.113.7');
  assert.equal(clientKey(req('35.191.0.1'), 1), '169.254.8.1');
  assert.equal(proxyHops({ CGF_PROXY_HOPS: '2' }), 2);
  for (const bad of ['-1', '4', '1.5', 'x']) assert.equal(proxyHops({ CGF_PROXY_HOPS: bad }), 0);
  assert.equal(proxyHops({}), 0);
});

test('garbage, a missing header and an oversized one never throw and never invent an address', () => {
  assert.equal(clientKey(req('not-an-ip')), '169.254.8.1');
  assert.equal(clientKey(req(undefined)), '169.254.8.1');
  assert.equal(clientKey(req('x'.repeat(5000))), '169.254.8.1');
  assert.equal(clientKey(req('1.2.3.4, ', '::1')), '1.2.3.4');
  assert.equal(clientKey({ headers: {}, socket: {} }), 'unknown');
  assert.equal(clientKey({ headers: { 'x-forwarded-for': ['5.5.5.5', '203.0.113.7'] }, socket: {} }), '203.0.113.7');
});

test('IPv6 is grouped by /64 and IPv4-mapped addresses read as IPv4', () => {
  assert.equal(clientKey(req('2001:db8:1:2:aaaa:bbbb:cccc:dddd')), clientKey(req('2001:DB8:1:2::1')));
  assert.notEqual(clientKey(req('2001:db8:1:2::1')), clientKey(req('2001:db8:1:3::1')));
  assert.equal(clientKey(req('::ffff:203.0.113.7')), '203.0.113.7');
});

test('a full table drops expired buckets only: flooding it with new clients does not free a limited one', () => {
  _resetRateLimit();
  const now = 1_800_000_000_000;
  const victim = req('203.0.113.7');
  for (let i = 0; i < 61; i++) rateLimited(victim, 60, now);
  assert.equal(rateLimited(victim, 60, now), true);
  for (let i = 0; i < 10_050; i++) rateLimited({ headers: {}, socket: { remoteAddress: `10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}` } }, 60, now);
  assert.equal(rateLimited(victim, 60, now), true, 'still limited after the table filled');
  assert.equal(rateLimited(req('198.51.100.200'), 60, now), true, 'a new client is held while the table is full of live buckets');
  assert.equal(rateLimited(req('198.51.100.200'), 60, now + MIN), false, 'and is served again once the minute turns over');
});
