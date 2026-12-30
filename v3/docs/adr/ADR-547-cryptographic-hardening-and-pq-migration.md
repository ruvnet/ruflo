# ADR-547: Cryptographic hardening and post-quantum migration

**Status**: Accepted (Phases 1–5 implemented; Phase 6 is a design record, not yet built)
**Date**: 2026-12-09
**Related**: ADR-096 (encryption at rest), ADR-058 (RVFA appliances), ADR-545 (provenance and pinning)

## Context

An audit of the cryptography in the release train (`@claude-flow/cli`, `@claude-flow/security`,
`@claude-flow/browser`, federation) against current NIST and NSA guidance found these gaps:

| # | Finding | Guidance |
|---|---|---|
| 1 | Only Ed25519 signatures (~190 call sites: helpers manifest, rvfa, federation, witness, marketplace trust). No post-quantum signature or key establishment. | NIST FIPS 203/204/205 (Aug 2024); NIST IR 8547 (classical public-key deprecated 2030, disallowed 2035); NSA CNSA 2.0 (ML-KEM-1024, ML-DSA-87, LMS/XMSS for software/firmware signing) |
| 2 | RVFA vault KDFs are inconsistent and weak: scrypt N=2^14 in the builder, PBKDF2 100k with a fixed name-derived salt in the runner. | NIST SP 800-132; OWASP: scrypt N>=2^17 or PBKDF2-SHA256 >=600k, or Argon2id (RFC 9106) |
| 3 | RVFA vault is not recoverable. The builder sealed keys under a random passphrase it discarded; the runner read the whole models section as if it were ciphertext, with a different KDF and layout, and swallowed every error. | Correctness |
| 4 | `RFE1` vault blobs have no key id, no versioning of the key schedule, no AAD, and use the master key directly. No rotation path. | NIST SP 800-38D (AAD), SP 800-108/56C (key separation) |
| 5 | Password hashing is bcryptjs (pure JS, silent 72-byte truncation, not memory-hard). | NIST SP 800-63B-4; OWASP |

Nothing needs changing in AES-256-GCM with random 96-bit IVs: SP 800-38D allows 2^32 random-IV
encryptions per key, far above this workload. SHA-256 is acceptable outside CNSA-scope systems.

Runtime facts that shape the design: the CLI supports Node >=20; Node 22 has no ML-KEM, ML-DSA or
Argon2 in `node:crypto`. Bulk AES-GCM through OpenSSL in `node:crypto` is hardware-accelerated;
a WASM reimplementation would be slower, so bulk encryption stays native.

## Decision

### Phase 1 — Vault `RFE2` (implemented)

```
| magic "RFE2" 4 | kid 4 | iv 12 | ciphertext N | tag 16 |
```

- Cipher key = HKDF-SHA256(master, "rfe2-enc"); the master key is never used directly.
- `kid` = first 4 bytes of HKDF(master, "rfe2-kid"): identifies the key without leaking it.
  A wrong key fails with a clear error before any decryption.
- AAD = magic || kid || optional caller context. The header is authenticated; a context string
  binds a blob to its store.
- `encryptBuffer` writes `RFE2`. `decryptBuffer` reads `RFE1` and `RFE2`. `rotateBlob` re-encrypts
  under a new key. `CLAUDE_FLOW_ENCRYPT_FORMAT=rfe1` keeps writing the legacy format while older CLIs
  still share a store (downgrade window; removed one minor release later).
- Subkeys are cached per master-key object, so steady-state cost is at or below `RFE1`.

### Phase 2 — RVFA vault (implemented)

- New `RVK2` layout: `"RVK2" || salt 32 || iv 12 || ciphertext || tag 16`, magic bound as AAD,
  scrypt N=2^17 r=8 p=1 (`encryption/kdf.ts`, shared). The legacy layout is still readable.
- The builder takes `--vault-passphrase` / `RVFA_VAULT_PASSPHRASE` and refuses to build a vault
  without one, because a vault nobody can open is worse than none.
- The runner now parses the models section, reads `vault.encrypted`, and fails loudly on a wrong
  passphrase or tampering instead of silently continuing without keys.

### Phase 3 — Hybrid signatures (implemented: library + RVFA)

Sign the helpers manifest, rvfa and marketplace artifacts with Ed25519 **and** ML-DSA-65
(ML-DSA-87 where CNSA 2.0 alignment is required). Envelope carries both; verifiers accept either
for one minor release, then require both. ML-DSA from `node:crypto` where present, otherwise an
audited WASM/JS implementation (`@noble/post-quantum` or a Rust build via wasm-bindgen), behind one
`Signer`/`Verifier` interface with feature detection. Signing keys stay in Secret Manager.
Follow-up ADR for the long-lived release-signing case: LMS/XMSS (SP 800-208) per CNSA 2.0.

### Phase 4 — Hybrid key establishment (implemented: primitive)

Federation session setup: X25519 + ML-KEM-768 (1024 for CNSA), keys combined with HKDF over both
shared secrets and the transcript. Falls back to X25519 for peers without ML-KEM.

### Phase 5 — Password hashing (implemented)

Argon2id (RFC 9106, m=64 MiB, t=3, p=1 floor) replacing bcryptjs, with transparent rehash on
successful verification and `$2` hashes accepted until rehashed. Native `node:crypto` Argon2 when
available, WASM otherwise.

## Consequences

- Stores written by this version with the default format are unreadable by CLIs older than this
  release. Mitigation: `CLAUDE_FLOW_ENCRYPT_FORMAT=rfe1`, and a release-note callout.
- RVFA builds with `--api-keys` now require a passphrase (previously they silently produced an
  unrecoverable vault). `scrypt` N=2^17 costs ~185 ms per derivation (was ~21 ms), paid once per
  build or run.
- Phases 3–5 add dependencies or WASM artifacts and change trust formats; each ships behind its own
  PR and, for 3 and 4, a dual-accept window.

## Validation and measurements

Measured on the dev workstation (Node 22, 64 KiB payload, 3000 iterations):

| Operation | Cost |
|---|---|
| `RFE1` encrypt | 16.2 µs |
| `RFE2` encrypt, cached subkey | 12.5 µs |
| `RFE2` encrypt, HKDF every call (uncached) | 15.1 µs |
| scrypt N=2^14 (old) | 21 ms |
| scrypt N=2^17 (new) | 185 ms |

Tests: `encryption-vault.test.ts` (RFE2 round-trip, RFE1 read compatibility, wrong key, header and
body tamper, AAD context binding, rotation, HKDF separation) and `rvfa-vault-adr547.test.ts`
(round-trip, wrong passphrase, tamper including header, fresh salt, legacy layout still readable).
Existing encryption-at-rest suites were updated for the new default magic.

## Implementation notes — phases 3–5

- **Phase 3.** `cli/src/crypto/hybrid-sig.ts`: Ed25519 (`node:crypto`) + ML-DSA-65/87 (`@noble/post-quantum`,
  pure JS, lazily imported so non-PQ paths pay nothing). Both signatures cover a domain-separated frame
  (`ruflo-hybrid-sig-v1 | alg | message`). `hybridVerify(..., 'either' | 'both')` implements the dual-accept
  window (`either`) and the end state (`both`). Wired into RVFA: `signAppliance(path, by, hybridKey?)` adds
  `signature.hybrid`; `verifyAppliance(path, { hybridPublicKey, policy })` enforces it. Callers that pass no
  hybrid key behave exactly as before, and old verifiers ignore the extra field. **Not yet switched to `both`:**
  that is a later minor release, after publishers have started emitting the envelope. The helpers manifest and
  marketplace artifacts still sign with Ed25519 only; extending them is the next step and needs a signing-key
  rotation plan (keys stay in Secret Manager).
- **Phase 4.** `cli/src/crypto/hybrid-kem.ts`: X25519 + ML-KEM-768/1024; session key is HKDF-SHA256 over both
  shared secrets bound to a SHA-256 of the transcript (both public values and the ML-KEM ciphertext).
  A peer with no ML-KEM key yields an X25519-only key and `x25519Only: true`, so policy can refuse the
  downgrade. **Federation wiring (3.85.5):** `HandshakeService` accepts an injected `kem` (`HandshakeKem`). The
  initiator's challenge carries a `kemOffer`; the responder's reply carries a `kemCiphertext` and its Ed25519
  signature covers a hash of both, so a swapped or stripped ciphertext fails verification. `kem.required`
  refuses peers that do not complete the exchange (no silent downgrade). The CLI supplies
  `createFederationKem()`; the plugin reads it from `config.handshakeKem`, so it is **opt-in** and the plugin
  gains no crypto dependency. Hosts that do not inject it behave exactly as before.
  **Still open:** signing the helpers manifest with ML-DSA needs a new key pinned in source and held in Secret
  Manager, which is an operator decision (the verifier is synchronous and fail-closed, so it must pin the key
  before it can require it).
- **Phase 5.** `security/src/argon2id.ts`: Argon2id (m=64 MiB, t=3, p=1) in PHC format via `@noble/hashes`,
  with a parameter cap against attacker-chosen DoS values. `PasswordHasher` hashes new passwords with
  Argon2id by default (`algorithm: 'bcrypt'` keeps the old behaviour), verifies both, and `needsRehash()`
  is true for bcrypt hashes so callers upgrade on the next successful login. Cost: ~350 ms per hash in pure
  JS (measured on Node 22); native `node:crypto` Argon2 is not used because Node 22 lacks it.
- New dependencies: `@noble/post-quantum@0.8.0` and `@noble/hashes` (both audited, zero native code,
  Node ≥ 20.19).

## Phase 6 — Long-lived release signing (design only)

CNSA 2.0 names LMS/XMSS (SP 800-208) for software and firmware signing. They are stateful hash-based
schemes: reusing a one-time key breaks them, so they cannot sit behind the stateless `Signer` interface
without a state store. Decision for a later PR: sign release artifacts (npm tarball digests, helpers manifest)
with a hybrid Ed25519 + ML-DSA-87 envelope now, and add LMS with its state held in a single-writer
Secret Manager counter (compare-and-swap before every signature, fail closed on any gap). Not built here
because a wrong state store silently voids the scheme's security.
