/**
 * @module tool-name
 *
 * v0.19 privacy hardening (ADR 039): the tool name on a tools/call request is client-controlled. A name the server
 * never listed is untrusted free text, so it must not become a span name, a metric label or an unbounded attribute.
 *
 * - A name is KNOWN when a tools/list response has contained it, or, before any listing was seen, when it is a
 *   short conservative identifier (at most `MAX_PRELISTING_NAMES` distinct ones, so a client cannot mint labels).
 * - A KNOWN name is used exactly as before.
 * - An UNKNOWN name is replaced by the fixed `UNKNOWN_TOOL_NAME` in the span name, metric labels and every event
 *   except `mcp.tool.integrity.unknown_name`. The `gen_ai.tool.name` span attribute and that event carry only a
 *   sanitized value (control and invisible-format characters removed, at most 64 UTF-16 code units) plus a
 *   SHA-256 prefix (`mcp.tool.name_hash`, 16 lowercase hex characters) of the exact name, for correlation.
 */
import { createHash } from 'node:crypto';

export const UNKNOWN_TOOL_NAME = '_unknown';
export const MAX_TOOL_NAME_ATTR_LENGTH = 64;
export const TOOL_NAME_HASH_LENGTH = 16;
export const MAX_KNOWN_TOOL_NAMES = 10000;
export const MAX_PRELISTING_NAMES = 256;
export const PRELISTING_NAME_PATTERN = '^[A-Za-z0-9._:/@-]{1,128}$';
const PRELISTING_NAME_RE = new RegExp(PRELISTING_NAME_PATTERN);
/** C0/C1 controls, line/paragraph separators, zero-width and bidi formatting characters, BOM. */
export const STRIP_PATTERN = '[\\u0000-\\u001f\\u007f-\\u009f\\u00ad\\u200b-\\u200f\\u2028-\\u202e\\u2060-\\u2064\\u2066-\\u206f\\ufeff]';
const STRIP_RE = new RegExp(STRIP_PATTERN, 'g');

/** @param {string} raw */
export function sanitizeToolName(raw) {
  let s = raw.replace(STRIP_RE, '');
  if (s.length > MAX_TOOL_NAME_ATTR_LENGTH) {
    s = s.slice(0, MAX_TOOL_NAME_ATTR_LENGTH);
    const last = s.charCodeAt(s.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) s = s.slice(0, -1); // never leave half a surrogate pair
  }
  return s;
}

/** @param {string} raw */
export function toolNameHash(raw) {
  return createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, TOOL_NAME_HASH_LENGTH);
}

export function createToolNameRegistry() {
  /** @type {Set<string>} */
  const listed = new Set();
  /** @type {Set<string>} */
  const preListing = new Set();
  return {
    /** @param {unknown} tools - `result.tools` of a tools/list response */
    observeListing(tools) {
      try {
        if (!Array.isArray(tools)) return;
        for (const t of tools) {
          const n = t?.name;
          if (typeof n === 'string' && n.length > 0 && listed.size < MAX_KNOWN_TOOL_NAMES) listed.add(n);
        }
      } catch {
        // never throw
      }
    },
    /**
     * @param {unknown} raw
     * @returns {{ name: unknown, known: boolean, attrName?: string, nameHash?: string }}
     */
    resolve(raw) {
      if (typeof raw !== 'string' || raw.length === 0) return { name: raw, known: true };
      if (listed.has(raw)) return { name: raw, known: true };
      if (listed.size === 0) {
        if (preListing.has(raw)) return { name: raw, known: true };
        if (preListing.size < MAX_PRELISTING_NAMES && PRELISTING_NAME_RE.test(raw)) {
          preListing.add(raw);
          return { name: raw, known: true };
        }
      }
      return { name: UNKNOWN_TOOL_NAME, known: false, attrName: sanitizeToolName(raw), nameHash: toolNameHash(raw) };
    },
  };
}
