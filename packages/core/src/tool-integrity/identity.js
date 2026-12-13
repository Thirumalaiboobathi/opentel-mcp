/**
 * @module tool-integrity/identity
 *
 * `service.version` and `service.instance.id` for integrity events (ADR 035), so a dashboard can group tool
 * hashes by replica. Source: the resource of a provider this library created, else the standard environment
 * variables. Values are copied as-is; nothing else from the resource is read.
 */

import { ATTR_SERVICE_VERSION, ATTR_SERVICE_INSTANCE_ID } from './attributes.js';

const MAX_VALUE_LENGTH = 128;

/**
 * Parses `OTEL_RESOURCE_ATTRIBUTES` (`k=v,k2=v2`, values percent-decoded), for only the two keys of interest.
 *
 * @param {string | undefined} raw
 * @returns {Record<string, string>}
 */
function parseResourceEnv(raw) {
  /** @type {Record<string, string>} */
  const out = {};
  if (typeof raw !== 'string') return out;
  for (const pair of raw.split(',')) {
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    const key = pair.slice(0, eq).trim();
    if (key !== ATTR_SERVICE_VERSION && key !== ATTR_SERVICE_INSTANCE_ID) continue;
    let value = pair.slice(eq + 1).trim();
    try {
      value = decodeURIComponent(value);
    } catch {
      // keep the raw value
    }
    if (value) out[key] = value;
  }
  return out;
}

/**
 * @param {Record<string, unknown> | undefined} resourceAttributes - Attributes of a resource this library built.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {Record<string, string>} Only the keys that have a value.
 */
export function resolveIdentityAttributes(resourceAttributes, env = process.env) {
  /** @type {Record<string, string>} */
  const out = {};
  try {
    const fromEnv = parseResourceEnv(env.OTEL_RESOURCE_ATTRIBUTES);
    if (!fromEnv[ATTR_SERVICE_VERSION] && env.OTEL_SERVICE_VERSION) fromEnv[ATTR_SERVICE_VERSION] = env.OTEL_SERVICE_VERSION;
    for (const key of [ATTR_SERVICE_VERSION, ATTR_SERVICE_INSTANCE_ID]) {
      const fromResource = resourceAttributes?.[key];
      const value = typeof fromResource === 'string' && fromResource ? fromResource : fromEnv[key];
      if (value) out[key] = String(value).slice(0, MAX_VALUE_LENGTH);
    }
  } catch {
    // never throw
  }
  return out;
}
