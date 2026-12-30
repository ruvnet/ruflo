/**
 * #5232: the neural import summary said "Signature Verified: Yes" whenever a
 * signature field existed. The Ed25519 check itself was only a best-effort
 * side effect: a verifier exception was logged as "skipped" and the import
 * still persisted, while the summary looked at metadata presence.
 *
 * This module owns the outcome the command uses for both decisions: a failed
 * or throwing verifier blocks persistence, and only `verified` renders Yes.
 */
import { webcrypto } from 'node:crypto';

export type ImportSignatureOutcome = 'verified' | 'failed' | 'skipped' | 'not-present' | 'missing-key';

export interface ImportSignatureCheck {
  outcome: ImportSignatureOutcome;
  error?: string;
}

export interface SignedImportData {
  pinataContent?: unknown;
  signature?: string;
  publicKey?: string;
}

/** Verify the import only when asked and when both fields are present. */
export async function verifyImportSignature(
  data: SignedImportData,
  verify: boolean,
): Promise<ImportSignatureCheck> {
  if (!verify) return { outcome: 'skipped' };
  if (!data.signature) return { outcome: 'not-present' };
  if (!data.publicKey) return { outcome: 'missing-key' };

  try {
    const publicKeyBytes = Buffer.from(data.publicKey.replace('ed25519:', ''), 'hex');
    const signatureBytes = Buffer.from(data.signature, 'hex');
    const publicKey = await webcrypto.subtle.importKey(
      'raw',
      publicKeyBytes,
      { name: 'Ed25519' },
      false,
      ['verify'],
    );
    const dataBytes = new TextEncoder().encode(JSON.stringify(data.pinataContent));
    const valid = await webcrypto.subtle.verify('Ed25519', publicKey, signatureBytes, dataBytes);
    return valid ? { outcome: 'verified' } : { outcome: 'failed', error: 'data may be tampered' };
  } catch (error) {
    return { outcome: 'failed', error: error instanceof Error ? error.message : String(error) };
  }
}

/** Only a successful verifier result may render Yes. */
export function importSignatureLabel(outcome: ImportSignatureOutcome): string {
  switch (outcome) {
    case 'verified': return 'Yes';
    case 'skipped': return 'Skipped (--no-verify)';
    case 'not-present': return 'N/A (no signature)';
    case 'missing-key': return 'N/A (no public key)';
    case 'failed': return 'No';
  }
}
