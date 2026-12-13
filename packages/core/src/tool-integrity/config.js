/**
 * @module tool-integrity/config
 *
 * Resolves the `toolIntegrity` option (ADR 029). Never throws; invalid input warns once and degrades.
 */

import { diag } from '@opentelemetry/api';
import { readFileSync } from 'node:fs';
import { TOOL_HASH_PATTERN } from './hash.js';

/** At most this many pins are used. */
export const MAX_PINS = 1000;
/** At most this many distinct tools are tracked per server; further tools are ignored. */
export const MAX_TRACKED_TOOLS = 1000;

/**
 * @typedef {object} ToolIntegrityConfig
 * @property {boolean} enabled
 * @property {Map<string, string>} pins - tool name -> expected `sha256:` hash.
 * @property {Map<string, { pinnedAtMs?: number, note?: string }>} pinMeta - ADR 035: optional per-pin metadata.
 */

/** Longest `note` kept (characters). */
export const MAX_PIN_NOTE_LENGTH = 256;
/** The pins file format version this library reads (docs/security/pins-format.md). */
export const PINS_FILE_VERSION = 1;

/** The only `pinnedAt` strings accepted: strict ISO-8601, so both runtimes read the same instant (no local-time guesses). */
const ISO_PINNED_AT = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2}))?$/;

/**
 * Reads one pin entry: a legacy `"sha256:..."` string, or `{ hash, pinnedAt?, note? }`.
 *
 * @param {unknown} entry
 * @returns {{ hash: string, pinnedAtMs?: number, note?: string, badPinnedAt?: boolean } | null}
 */
export function parsePinEntry(entry) {
  if (typeof entry === 'string') return TOOL_HASH_PATTERN.test(entry) ? { hash: entry } : null;
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const { hash, pinnedAt, note } = /** @type {Record<string, unknown>} */ (entry);
  if (typeof hash !== 'string' || !TOOL_HASH_PATTERN.test(hash)) return null;
  /** @type {{ hash: string, pinnedAtMs?: number, note?: string, badPinnedAt?: boolean }} */
  const out = { hash };
  if (pinnedAt !== undefined) {
    const ms = typeof pinnedAt === 'string' ? (ISO_PINNED_AT.test(pinnedAt) ? Date.parse(pinnedAt) : NaN) : typeof pinnedAt === 'number' ? pinnedAt : NaN;
    if (Number.isFinite(ms) && ms >= 0) out.pinnedAtMs = ms;
    else out.badPinnedAt = true;
  }
  if (typeof note === 'string') out.note = note.slice(0, MAX_PIN_NOTE_LENGTH);
  return out;
}

/**
 * Loads the versioned pins file (docs/security/pins-format.md). Never throws; returns `null` and warns once.
 *
 * @param {string} file
 * @returns {Record<string, unknown> | null}
 */
function loadPinsFile(file) {
  try {
    const doc = JSON.parse(readFileSync(file, 'utf8'));
    if (doc === null || typeof doc !== 'object' || doc.version !== PINS_FILE_VERSION || doc.pins === null || typeof doc.pins !== 'object' || Array.isArray(doc.pins)) {
      diag.warn(`opentel-mcp: toolIntegrity.pinsFile must be a version ${PINS_FILE_VERSION} pins document; ignoring it. See docs/security/pins-format.md.`);
      return null;
    }
    return doc.pins;
  } catch {
    diag.warn('opentel-mcp: toolIntegrity.pinsFile could not be read or parsed; ignoring it. See docs/security/pins-format.md.');
    return null;
  }
}

/**
 * @param {unknown} partial
 * @returns {ToolIntegrityConfig}
 */
export function resolveToolIntegrityConfig(partial) {
  const config = { enabled: false, pins: new Map(), pinMeta: new Map() };
  try {
    if (partial === undefined) return config;
    if (partial === null || typeof partial !== 'object' || Array.isArray(partial)) {
      diag.warn('opentel-mcp: toolIntegrity must be an object like { enabled: true }; ignoring it. See ADR 029.');
      return config;
    }
    const { enabled, pinsFile } = /** @type {Record<string, unknown>} */ (partial);
    let { pins } = /** @type {Record<string, unknown>} */ (partial);
    if (typeof pinsFile === 'string' && pinsFile.length > 0) {
      const fromFile = loadPinsFile(pinsFile);
      if (fromFile !== null) pins = { ...fromFile, ...(pins !== null && typeof pins === 'object' && !Array.isArray(pins) ? pins : {}) };
    } else if (pinsFile !== undefined) {
      diag.warn('opentel-mcp: toolIntegrity.pinsFile must be a non-empty string path; ignoring it. See docs/security/pins-format.md.');
    }
    if (enabled !== undefined) {
      if (typeof enabled === 'boolean') config.enabled = enabled;
      else diag.warn('opentel-mcp: toolIntegrity.enabled must be a boolean; tool integrity stays off. See ADR 029.');
    }
    if (pins !== undefined) {
      if (pins === null || typeof pins !== 'object' || Array.isArray(pins)) {
        diag.warn('opentel-mcp: toolIntegrity.pins must be an object of tool name -> "sha256:<64 hex>"; ignoring it. See ADR 029.');
      } else {
        let skipped = 0;
        let badPinnedAt = 0;
        const names = Object.keys(pins);
        if (names.length > MAX_PINS) skipped += names.length - MAX_PINS;
        for (const name of names.slice(0, MAX_PINS)) {
          const parsed = parsePinEntry(/** @type {Record<string, unknown>} */ (pins)[name]);
          if (parsed === null) {
            skipped++;
            continue;
          }
          config.pins.set(name, parsed.hash);
          if (parsed.pinnedAtMs !== undefined || parsed.note !== undefined) {
            config.pinMeta.set(name, { pinnedAtMs: parsed.pinnedAtMs, note: parsed.note });
          }
          if (parsed.badPinnedAt) badPinnedAt++;
        }
        if (badPinnedAt > 0) {
          diag.warn(`opentel-mcp: toolIntegrity.pins: ${badPinnedAt} pinnedAt value(s) were not valid ISO-8601 dates and were ignored. See ADR 035.`);
        }
        if (skipped > 0) {
          diag.warn(
            `opentel-mcp: toolIntegrity.pins: ${skipped} entr${skipped === 1 ? 'y was' : 'ies were'} skipped (each value must ` +
              `be sha256:<64 lowercase hex> or { hash, pinnedAt?, note? }, and at most ${MAX_PINS} pins are used). See ADR 029.`,
          );
        }
      }
    }
  } catch {
    try {
      diag.warn('opentel-mcp: could not read the toolIntegrity option; tool integrity stays off. See ADR 029.');
    } catch {
      // never throw
    }
    return { enabled: false, pins: new Map(), pinMeta: new Map() };
  }
  return config;
}
