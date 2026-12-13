/**
 * @module caller-identity
 *
 * Opt-in caller identity on sensitive-tool audit events (ADR 036, v0.19.0). The only thing ever recorded is
 * `mcp.caller.id_hash`: lowercase hex SHA-256 of `salt + ":" + subject`, both UTF-8. The token, the raw subject
 * and every other claim stay in memory for the duration of this function call and are never stored, exported or
 * logged. A hash is a pseudonym: anyone who holds the salt can confirm a guess.
 */

import { createHash } from 'node:crypto';
import { diag } from '@opentelemetry/api';
import { ATTR_MCP_CALLER_ID_HASH } from './attributes.js';

/** Longest subject accepted (characters); longer values are ignored. */
export const MAX_SUBJECT_LENGTH = 512;
/** Longest token examined when looking for a `sub` claim (characters). */
export const MAX_TOKEN_LENGTH = 16_384;

/**
 * @typedef {object} CallerIdentityConfig
 * @property {boolean} enabled
 * @property {string} salt
 * @property {'jwt-sub' | 'client-id' | ((extra: unknown) => unknown)} source
 */

/** @returns {CallerIdentityConfig} */
const off = () => ({ enabled: false, salt: '', source: 'jwt-sub' });

/**
 * Resolves `callerIdentity`. Never throws. Enabling without a salt is refused with one warning (no default salt:
 * a published one would make the hash a lookup table).
 *
 * @param {unknown} partial
 * @returns {CallerIdentityConfig}
 */
export function resolveCallerIdentityConfig(partial) {
  const config = off();
  try {
    if (partial === undefined) return config;
    if (partial === null || typeof partial !== 'object' || Array.isArray(partial)) {
      diag.warn('opentel-mcp: callerIdentity must be an object like { enabled: true, salt: "..." }; ignoring it. See ADR 036.');
      return config;
    }
    const { enabled, salt, source } = /** @type {Record<string, unknown>} */ (partial);
    if (enabled !== true) {
      if (enabled !== undefined && enabled !== false) diag.warn('opentel-mcp: callerIdentity.enabled must be a boolean; caller identity stays off. See ADR 036.');
      return config;
    }
    if (typeof salt !== 'string' || salt.length === 0) {
      diag.warn('opentel-mcp: callerIdentity.enabled requires a non-empty callerIdentity.salt; caller identity stays off. See ADR 036.');
      return config;
    }
    if (source !== undefined && source !== 'jwt-sub' && source !== 'client-id' && typeof source !== 'function') {
      diag.warn('opentel-mcp: callerIdentity.source must be "jwt-sub", "client-id" or a function; using "jwt-sub". See ADR 036.');
    }
    return {
      enabled: true,
      salt,
      source: source === 'client-id' || typeof source === 'function' ? /** @type {any} */ (source) : 'jwt-sub',
    };
  } catch {
    try {
      diag.warn('opentel-mcp: could not read the callerIdentity option; caller identity stays off. See ADR 036.');
    } catch {
      // never throw
    }
    return off();
  }
}

/**
 * `sha256(salt + ":" + subject)` as lowercase hex. The shared, language-neutral definition (see the
 * `caller-hash.json` conformance fixtures).
 *
 * @param {string} salt
 * @param {string} subject
 * @returns {string}
 */
export function hashCallerId(salt, subject) {
  return createHash('sha256').update(`${salt}:${subject}`, 'utf8').digest('hex');
}

/**
 * The `sub` claim of a JWT, decoded WITHOUT verification (the host's auth layer owns verification; this value is
 * only hashed for correlation). `undefined` when `token` is not a JWT or has no string `sub`.
 *
 * @param {unknown} token
 * @returns {string | undefined}
 */
export function jwtSubject(token) {
  try {
    if (typeof token !== 'string' || token.length > MAX_TOKEN_LENGTH) return undefined;
    const parts = token.split('.');
    if (parts.length !== 3) return undefined;
    const payload = JSON.parse(Buffer.from(parts[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
    return typeof payload?.sub === 'string' ? payload.sub : undefined;
  } catch {
    return undefined;
  }
}

/**
 * @param {unknown} extra - The handler's second argument (v1 `extra`, v2 `ctx`).
 * @returns {any} AuthInfo-like or undefined.
 */
function authInfoOf(extra) {
  const e = /** @type {any} */ (extra);
  return e?.authInfo ?? e?.http?.authInfo;
}

/**
 * The caller attribute for one call, or `{}`. Never throws; the subject never leaves this function.
 *
 * @param {CallerIdentityConfig | null | undefined} config
 * @param {unknown} extra
 * @returns {Record<string, string>}
 */
export function callerAttributes(config, extra) {
  try {
    if (!config?.enabled) return {};
    let subject;
    if (typeof config.source === 'function') subject = config.source(extra);
    else {
      const info = authInfoOf(extra);
      subject = config.source === 'client-id' ? info?.clientId : (jwtSubject(info?.token) ?? info?.extra?.sub);
    }
    if (typeof subject !== 'string' || subject.length === 0 || subject.length > MAX_SUBJECT_LENGTH) return {};
    return { [ATTR_MCP_CALLER_ID_HASH]: hashCallerId(config.salt, subject) };
  } catch {
    return {};
  }
}
