/**
 * @module tool-integrity/failure-kind
 *
 * Which failures may raise the rug-pull composite (ADR 035): argument/validation errors and unknown-name errors,
 * and never auth, timeout, network, upstream or anything else. Pure, so both runtimes share fixtures for it.
 */

/**
 * @param {string} category - The ADR 006 failure category ('' when fingerprinting is off).
 * @param {string | undefined} channel - The ADR 007 failure channel.
 * @param {boolean} authShaped - The failure also looks like an auth failure (see `isAuthShaped`).
 * @returns {'validation' | 'unknown_name' | null}
 */
export function integrityFailureKind(category, channel, authShaped) {
  if (authShaped || category === 'auth') return null;
  if (channel === 'protocol.not_found') return 'unknown_name';
  if (category === 'validation' || channel === 'protocol.input') return 'validation';
  return null;
}
