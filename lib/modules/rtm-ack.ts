import { sha256 } from '@noble/hashes/sha2.js';

/** ACKs identify the complete payload, including commands with identical prefixes. */
export function rtmAckId(payload: Uint8Array | string): string {
  const bytes = typeof payload === 'string' ? new TextEncoder().encode(payload) : payload;
  return Array.from(sha256(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
}
