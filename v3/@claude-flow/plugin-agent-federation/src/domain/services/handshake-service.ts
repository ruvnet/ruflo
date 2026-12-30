import { FederationNode } from '../entities/federation-node.js';
import { FederationSession, type SessionMetrics } from '../entities/federation-session.js';
import { TrustLevel } from '../entities/trust-level.js';
import { createHash } from 'node:crypto';

export const HANDSHAKE_SIGNATURE_CONTEXT = 'ruflo:federation:handshake:v1:';

export interface HandshakeChallenge {
  readonly challengeId: string;
  readonly nonce: string;
  readonly timestamp: string;
  readonly sourceNodeId: string;
  readonly targetNodeId: string;
  /** ADR-547 phase 4: initiator's hybrid (X25519 + ML-KEM) public key, base64. Absent when KEM is not configured. */
  readonly kemOffer?: string;
}

export interface HandshakeChallengeResponse {
  readonly challengeId: string;
  readonly signedNonce: string;
  readonly publicKey: string;
  readonly capabilities: readonly string[];
  /** Hybrid KEM ciphertext answering the offer, base64. The signature covers it, so it cannot be swapped in transit. */
  readonly kemCiphertext?: string;
}

/** Pluggable hybrid key establishment; the plugin takes no crypto dependency of its own. */
export interface HandshakeKem {
  /** True: refuse a peer that does not complete the hybrid exchange (no silent downgrade). */
  readonly required?: boolean;
  generate(): Promise<{ offer: string; state: unknown }>;
  encapsulate(offer: string): Promise<{ ciphertext: string; sessionKey: Buffer }>;
  decapsulate(state: unknown, ciphertext: string): Promise<Buffer>;
}

export interface HandshakeResult {
  readonly success: boolean;
  readonly session?: FederationSession;
  readonly error?: string;
  /** The peer answered with the key pinned for its node id. False means the key was only claimed. */
  readonly pinned?: boolean;
  /** Hybrid-KEM session key when the exchange completed; absent otherwise. */
  readonly kemSessionKey?: Buffer;
}

export interface HandshakeServiceDeps {
  generateSessionId: () => string;
  generateSessionToken: () => string;
  generateNonce: () => string;
  /** Sign/verify the provided domain-bound bytes without adding another prefix. */
  signChallenge: (payload: string) => Promise<string>;
  verifySignature: (payload: string, signature: string, publicKey: string) => Promise<boolean>;
  /** The Ed25519 key (hex) the operator pinned for a node id. Without a pin, a handshake proves nothing about who answered. */
  pinnedKeyFor?: (nodeId: string) => string | undefined;
  getLocalNodeId: () => string;
  getLocalPublicKey: () => string;
  getLocalCapabilities: () => readonly string[];
  kem?: HandshakeKem;
}

const kemBinding = (offer: string, ct: string): string =>
  '|kem:' + createHash('sha256').update(offer).update('\0').update(ct).digest('hex');

export interface HandshakeConfig {
  readonly sessionTtlMs: number;
  readonly maxSessionTtlMs: number;
  readonly heartbeatIntervalMs: number;
  readonly challengeTimeoutMs: number;
}

const DEFAULT_HANDSHAKE_CONFIG: HandshakeConfig = {
  sessionTtlMs: 3_600_000,
  maxSessionTtlMs: 86_400_000,
  heartbeatIntervalMs: 30_000,
  challengeTimeoutMs: 10_000,
};

export class HandshakeService {
  private readonly deps: HandshakeServiceDeps;
  private readonly config: HandshakeConfig;
  private readonly pendingChallenges: Map<string, { challenge: HandshakeChallenge; expiresAt: number; kemState?: unknown }>;
  private readonly responderKeys = new Map<string, Buffer>();

  constructor(deps: HandshakeServiceDeps, config?: Partial<HandshakeConfig>) {
    this.deps = deps;
    this.config = { ...DEFAULT_HANDSHAKE_CONFIG, ...config };
    this.pendingChallenges = new Map();
  }

  async initiateHandshake(remoteNode: FederationNode): Promise<HandshakeChallenge> {
    const nonce = this.deps.generateNonce();
    const kem = this.deps.kem ? await this.deps.kem.generate() : undefined;
    const challenge: HandshakeChallenge = {
      challengeId: this.deps.generateSessionId(),
      nonce,
      timestamp: new Date().toISOString(),
      sourceNodeId: this.deps.getLocalNodeId(),
      targetNodeId: remoteNode.nodeId,
      ...(kem ? { kemOffer: kem.offer } : {}),
    };

    this.pendingChallenges.set(challenge.challengeId, {
      challenge,
      kemState: kem?.state,
      expiresAt: Date.now() + this.config.challengeTimeoutMs,
    });

    this.cleanExpiredChallenges();
    return challenge;
  }

  async respondToHandshake(challenge: HandshakeChallenge): Promise<HandshakeChallengeResponse> {
    let kemCiphertext: string | undefined;
    if (challenge.kemOffer && this.deps.kem) {
      const e = await this.deps.kem.encapsulate(challenge.kemOffer);
      kemCiphertext = e.ciphertext;
      this.responderKeys.set(challenge.challengeId, e.sessionKey);
    }
    const binding = kemCiphertext ? kemBinding(challenge.kemOffer!, kemCiphertext) : '';
    const signedNonce = await this.deps.signChallenge(HANDSHAKE_SIGNATURE_CONTEXT + challenge.nonce + binding);

    return {
      ...(kemCiphertext ? { kemCiphertext } : {}),
      challengeId: challenge.challengeId,
      signedNonce,
      publicKey: this.deps.getLocalPublicKey(),
      capabilities: this.deps.getLocalCapabilities(),
    };
  }

  /** The responder's copy of the hybrid session key, released once. */
  takeKemKey(challengeId: string): Buffer | undefined {
    const k = this.responderKeys.get(challengeId);
    this.responderKeys.delete(challengeId);
    return k;
  }

  async verifyChallenge(
    response: HandshakeChallengeResponse,
    remoteNode: FederationNode,
  ): Promise<HandshakeResult> {
    const pending = this.pendingChallenges.get(response.challengeId);

    if (!pending) {
      return { success: false, error: 'Unknown or expired challenge' };
    }

    // A response answers one challenge, issued to one node: it cannot be replayed by another.
    if (pending.challenge.targetNodeId !== remoteNode.nodeId) {
      this.pendingChallenges.delete(response.challengeId);
      return { success: false, error: 'Response is not from the node that was challenged' };
    }

    if (Date.now() > pending.expiresAt) {
      this.pendingChallenges.delete(response.challengeId);
      return { success: false, error: 'Challenge expired' };
    }

    // The response carries its own key, so a valid signature only proves possession of that key.
    // Identity comes from the key the operator pinned for this node id.
    const pinned = this.deps.pinnedKeyFor?.(remoteNode.nodeId);
    if (pinned !== undefined && pinned.toLowerCase() !== response.publicKey.toLowerCase()) {
      this.pendingChallenges.delete(response.challengeId);
      return { success: false, error: 'Peer key does not match the pinned key' };
    }

    const offer = pending.challenge.kemOffer;
    if (offer && this.deps.kem?.required && !response.kemCiphertext) {
      this.pendingChallenges.delete(response.challengeId);
      return { success: false, error: 'Peer did not complete the required hybrid key exchange' };
    }
    const binding = offer && response.kemCiphertext ? kemBinding(offer, response.kemCiphertext) : '';
    const isValid = await this.deps.verifySignature(
      HANDSHAKE_SIGNATURE_CONTEXT + pending.challenge.nonce + binding,
      response.signedNonce,
      response.publicKey,
    );

    this.pendingChallenges.delete(response.challengeId);

    if (!isValid) {
      return { success: false, error: 'Invalid challenge signature' };
    }

    let kemSessionKey: Buffer | undefined;
    if (offer && response.kemCiphertext && this.deps.kem) {
      try {
        kemSessionKey = await this.deps.kem.decapsulate(pending.kemState, response.kemCiphertext);
      } catch {
        return { success: false, error: 'Hybrid key exchange failed' };
      }
    }

    const localCapabilities = this.deps.getLocalCapabilities();
    const negotiatedCapabilities = localCapabilities.filter(
      cap => response.capabilities.includes(cap),
    );

    const now = new Date();
    const session = new FederationSession({
      sessionId: this.deps.generateSessionId(),
      localNodeId: this.deps.getLocalNodeId(),
      remoteNodeId: remoteNode.nodeId,
      trustLevel: pinned !== undefined ? TrustLevel.ATTESTED : TrustLevel.UNTRUSTED,
      negotiatedCapabilities,
      createdAt: now,
      expiresAt: new Date(now.getTime() + this.config.sessionTtlMs),
      heartbeatInterval: this.config.heartbeatIntervalMs,
      sessionToken: this.deps.generateSessionToken(),
      metrics: FederationSession.createMetrics(),
    });

    if (pinned !== undefined) remoteNode.updateTrustLevel(TrustLevel.ATTESTED);
    remoteNode.markSeen();

    return { success: true, session, pinned: pinned !== undefined, ...(kemSessionKey ? { kemSessionKey } : {}) };
  }

  /**
   * Establish a capability-limited session from discovery evidence.
   *
   * A signed manifest proves that the advertised key bound the protocol list;
   * it does not prove live challenge response, so this path never elevates
   * beyond VERIFIED. Endpoint-only peers remain UNTRUSTED with no negotiated
   * optional capabilities. A future wire handshake may elevate either session
   * after authenticating a response received from the remote process.
   */
  establishDiscoverySession(
    remoteNode: FederationNode,
    verifiedManifest: boolean,
  ): FederationSession {
    const remoteCapabilities = verifiedManifest
      ? remoteNode.capabilities.supportedProtocols
      : [];
    const negotiatedCapabilities = this.deps.getLocalCapabilities().filter(
      (capability) => remoteCapabilities.includes(capability),
    );
    const now = new Date();
    return new FederationSession({
      sessionId: this.deps.generateSessionId(),
      localNodeId: this.deps.getLocalNodeId(),
      remoteNodeId: remoteNode.nodeId,
      trustLevel: verifiedManifest ? TrustLevel.VERIFIED : TrustLevel.UNTRUSTED,
      negotiatedCapabilities,
      createdAt: now,
      expiresAt: new Date(now.getTime() + this.config.sessionTtlMs),
      heartbeatInterval: this.config.heartbeatIntervalMs,
      sessionToken: this.deps.generateSessionToken(),
      metrics: FederationSession.createMetrics(),
    });
  }

  renewSession(session: FederationSession): FederationSession {
    const remainingTtl = this.config.maxSessionTtlMs - (Date.now() - session.createdAt.getTime());
    const renewalTtl = Math.min(this.config.sessionTtlMs, remainingTtl);

    if (renewalTtl <= 0) {
      throw new Error('Session has exceeded maximum TTL and cannot be renewed');
    }

    session.renew(new Date(Date.now() + renewalTtl));
    return session;
  }

  private cleanExpiredChallenges(): void {
    const now = Date.now();
    for (const [id, pending] of this.pendingChallenges) {
      if (now > pending.expiresAt) {
        this.pendingChallenges.delete(id);
      }
    }
  }
}
