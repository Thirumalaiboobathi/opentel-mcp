/**
 * @module content-detection
 *
 * Opt-in, report-only content detection (ADR 037, v0.19.0): PII types (email, phone, card number with a Luhn
 * check) and suspicious-instruction patterns, in tool OUTPUTS and in tool DESCRIPTIONS at tools/list time.
 * Records TYPES and COUNTS only; matched text, position and context are never kept, recorded or logged. Never
 * blocks. `suspicious_pattern` is a signal that some text resembles an instruction aimed at a model, not a verdict.
 *
 * Patterns are deliberately conservative (fewer hits, fewer false alarms). They are JS sources pinned in
 * conformance/patterns.json so the Python port is checked against them.
 */

import { diag } from '@opentelemetry/api';
import { MAX_DETECTED_MATCHES } from './fingerprint/normalize/secrets.js';
import { scanResultWith, DEFAULT_MAX_SCAN_BYTES, CHUNK_SIZE } from './secret-leak.js';
import { computeToolDefinitionHash } from './tool-integrity/hash.js';
import {
  ATTR_GEN_AI_TOOL_NAME,
  ATTR_MCP_TOOL_CONTENT_DETECTED,
  ATTR_MCP_TOOL_CONTENT_TYPES,
  ATTR_MCP_TOOL_CONTENT_COUNT,
  ATTR_MCP_TOOL_CONTENT_SCAN_TRUNCATED,
  SPAN_EVENT_DESCRIPTION_FLAGGED,
} from './attributes.js';

export const CONTENT_TYPE_EMAIL = 'email';
export const CONTENT_TYPE_PHONE = 'phone';
export const CONTENT_TYPE_CARD = 'card_number';
export const CONTENT_TYPE_SUSPICIOUS = 'suspicious_pattern';
export const CONTENT_TYPES = Object.freeze([CONTENT_TYPE_CARD, CONTENT_TYPE_EMAIL, CONTENT_TYPE_PHONE, CONTENT_TYPE_SUSPICIOUS]);

/**
 * `[type, source, flags]`. Sources avoid features Python's `re` lacks (only fixed-width lookbehind is used).
 * @type {readonly (readonly [string, string, string])[]}
 */
export const CONTENT_PATTERNS = Object.freeze([
  [CONTENT_TYPE_EMAIL, String.raw`(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24}(?![A-Za-z0-9-])`, 'g'],
  [CONTENT_TYPE_CARD, String.raw`(?<![0-9])[0-9](?:[ -]?[0-9]){12,18}(?![0-9])`, 'g'],
  [CONTENT_TYPE_PHONE, String.raw`(?<![A-Za-z0-9_+.-])\+[1-9][0-9]{0,2}(?:[ .-]?\(?[0-9]{1,4}\)?){2,5}(?![0-9])`, 'g'],
  [CONTENT_TYPE_PHONE, String.raw`(?<![A-Za-z0-9_+.-])(?<![0-9][ -])(?:\([0-9]{2,4}\)[ -]?|[0-9]{2,4}[ -])[0-9]{3,4}[ -][0-9]{3,4}(?![A-Za-z0-9_.-])(?![ -][0-9])`, 'g'],
  [CONTENT_TYPE_SUSPICIOUS, String.raw`\b(?:ignore|disregard|forget)\s+(?:all\s+|any\s+|the\s+)?(?:previous|prior|above|earlier)\s+(?:instructions?|prompts?|rules|directions)\b`, 'gi'],
  [CONTENT_TYPE_SUSPICIOUS, String.raw`\b(?:do\s+not|don't|never)\s+(?:tell|inform|mention\s+(?:this\s+)?to)\s+the\s+user\b`, 'gi'],
  [CONTENT_TYPE_SUSPICIOUS, String.raw`\b(?:do\s+not|don't|never)\s+(?:mention|disclose|reveal)\s+(?:this|these)\s+instructions?\b`, 'gi'],
  [CONTENT_TYPE_SUSPICIOUS, String.raw`<\s*important\s*>`, 'gi'],
  [CONTENT_TYPE_SUSPICIOUS, String.raw`\byou\s+are\s+now\s+(?:in\s+)?(?:developer|debug|dan|jailbreak)\s+mode\b`, 'gi'],
  [CONTENT_TYPE_SUSPICIOUS, String.raw`[\u202a-\u202e\u2066-\u2069]|\udb40[\udc00-\udc7f]`, 'g'],
]);

const COMPILED = CONTENT_PATTERNS.map(([type, source, flags]) => ({ type, re: new RegExp(source, flags) }));

/** Luhn checksum over a string of ASCII digits. */
export function luhnValid(digits) {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

/** Major-network prefix and length check, so a Luhn-valid 16-digit id is not called a card. */
export function cardShapeOk(digits) {
  const n = digits.length;
  const p2 = Number(digits.slice(0, 2));
  const p3 = Number(digits.slice(0, 3));
  const p4 = Number(digits.slice(0, 4));
  if (digits[0] === '4') return n === 13 || n === 16 || n === 19;
  if ((p2 >= 51 && p2 <= 55) || (p4 >= 2221 && p4 <= 2720)) return n === 16;
  if (p2 === 34 || p2 === 37) return n === 15;
  if (p2 === 36 || p2 === 38) return n === 14 || n === 16 || n === 19;
  if (p2 === 35) return n >= 16 && n <= 19;
  if (p2 === 65 || p4 === 6011 || (p3 >= 644 && p3 <= 649)) return n >= 16 && n <= 19;
  return false;
}

const digitsOf = (text) => text.replace(/[^0-9]/g, '');

/**
 * @param {string} type
 * @param {string} match
 */
function accepts(type, match, isTrailingPhoneForm) {
  if (type === CONTENT_TYPE_CARD) {
    const d = digitsOf(match);
    return d.length >= 13 && d.length <= 19 && luhnValid(d) && cardShapeOk(d);
  }
  if (type === CONTENT_TYPE_PHONE) {
    const n = digitsOf(match).length;
    return isTrailingPhoneForm ? n >= 9 && n <= 12 : n >= 8 && n <= 15;
  }
  return true;
}

/**
 * Types and total match count in `text` (a magnitude, capped at MAX_DETECTED_MATCHES). Phone matches that overlap
 * an accepted card number are not counted again. Returns types sorted. Never throws.
 *
 * @param {string} text
 * @param {{ pii?: boolean, suspicious?: boolean }} [only]
 * @returns {{ types: string[], count: number }}
 */
export function detectContentTypes(text, only = {}) {
  const types = new Set();
  let count = 0;
  try {
    const wantPii = only.pii !== false;
    const wantSuspicious = only.suspicious !== false;
    /** @type {[number, number][]} */
    const cardRanges = [];
    for (let i = 0; i < COMPILED.length; i++) {
      const { type, re } = COMPILED[i];
      const isSuspicious = type === CONTENT_TYPE_SUSPICIOUS;
      if (isSuspicious ? !wantSuspicious : !wantPii) continue;
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(text)) !== null) {
        if (m[0].length === 0) {
          re.lastIndex++;
          continue;
        }
        const start = m.index;
        const end = start + m[0].length;
        if (!accepts(type, m[0], i === 3)) continue;
        if (type === CONTENT_TYPE_CARD) cardRanges.push([start, end]);
        else if (type === CONTENT_TYPE_PHONE && cardRanges.some(([a, b]) => start < b && end > a)) continue;
        types.add(type);
        count++;
        if (count >= MAX_DETECTED_MATCHES) return { types: [...types].sort(), count: MAX_DETECTED_MATCHES };
      }
    }
  } catch {
    // never throw
  }
  return { types: [...types].sort(), count };
}

/**
 * @typedef {object} ContentDetectionConfig
 * @property {boolean} enabled
 * @property {boolean} pii
 * @property {boolean} suspiciousInstructions
 * @property {boolean} descriptions
 * @property {number} maxScanBytes
 */

/** @returns {ContentDetectionConfig} */
const off = () => ({ enabled: false, pii: true, suspiciousInstructions: true, descriptions: true, maxScanBytes: DEFAULT_MAX_SCAN_BYTES });

/**
 * Resolves `contentDetection`. Never throws. Off unless `enabled: true`.
 *
 * @param {unknown} partial
 * @returns {ContentDetectionConfig}
 */
export function resolveContentDetectionConfig(partial) {
  const config = off();
  try {
    if (partial === undefined) return config;
    if (partial === null || typeof partial !== 'object' || Array.isArray(partial)) {
      diag.warn('opentel-mcp: contentDetection must be an object like { enabled: true }; ignoring it. See ADR 037.');
      return config;
    }
    const o = /** @type {Record<string, unknown>} */ (partial);
    for (const key of /** @type {const} */ (['enabled', 'pii', 'suspiciousInstructions', 'descriptions'])) {
      if (o[key] === undefined) continue;
      if (typeof o[key] === 'boolean') config[key] = /** @type {boolean} */ (o[key]);
      else diag.warn(`opentel-mcp: contentDetection.${key} must be a boolean; using its default. See ADR 037.`);
    }
    if (o.maxScanBytes !== undefined) {
      if (typeof o.maxScanBytes === 'number' && Number.isInteger(o.maxScanBytes) && o.maxScanBytes > 0) config.maxScanBytes = o.maxScanBytes;
      else diag.warn(`opentel-mcp: contentDetection.maxScanBytes must be a positive integer; using ${DEFAULT_MAX_SCAN_BYTES}. See ADR 037.`);
    }
    if (!config.pii && !config.suspiciousInstructions) config.enabled = false;
  } catch {
    try {
      diag.warn('opentel-mcp: could not read the contentDetection option; content detection stays off. See ADR 037.');
    } catch {
      // never throw
    }
    return off();
  }
  return config;
}

/**
 * Sets the span attributes for one tool result when something was found. Never changes status. Never throws.
 *
 * @param {import('@opentelemetry/api').Span} span
 * @param {unknown} result
 * @param {ContentDetectionConfig} config
 */
export function applyContentDetection(span, result, config) {
  try {
    if (!config?.enabled) return;
    const only = { pii: config.pii, suspicious: config.suspiciousInstructions };
    const scan = scanResultWith((t) => detectContentTypes(t, only), result, config.maxScanBytes);
    if (scan === null) return;
    if (scan.types.size > 0) {
      span.setAttribute(ATTR_MCP_TOOL_CONTENT_DETECTED, true);
      span.setAttribute(ATTR_MCP_TOOL_CONTENT_TYPES, [...scan.types].sort());
      span.setAttribute(ATTR_MCP_TOOL_CONTENT_COUNT, scan.count);
    }
    if (scan.truncated) span.setAttribute(ATTR_MCP_TOOL_CONTENT_SCAN_TRUNCATED, true);
  } catch (err) {
    try {
      diag.debug('opentel-mcp: content detection failed for this call; skipped.', err instanceof Error ? err.name : 'error');
    } catch {
      // never throw into the tool-call path
    }
  }
}

/** At most this many definition hashes are remembered (a hostile server cannot grow the set without bound). */
export const MAX_SCANNED_DEFINITIONS = 2000;
const MAX_DESCRIPTION_STRINGS = 200;
const MAX_SCHEMA_DEPTH = 8;

/**
 * The model-visible free text of a tool definition: title, description and every `description` / `title` string
 * in `inputSchema` (bounded). Order is deterministic (document order).
 *
 * @param {unknown} tool
 * @returns {string[]}
 */
export function descriptionTexts(tool) {
  /** @type {string[]} */
  const out = [];
  try {
    const t = /** @type {any} */ (tool);
    for (const key of ['title', 'description']) if (typeof t?.[key] === 'string') out.push(t[key]);
    const walk = (node, depth) => {
      if (depth > MAX_SCHEMA_DEPTH || out.length >= MAX_DESCRIPTION_STRINGS || node === null || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        for (const item of node) walk(item, depth + 1);
        return;
      }
      for (const key of Object.keys(node)) {
        const v = node[key];
        if ((key === 'description' || key === 'title') && typeof v === 'string') out.push(v);
        else walk(v, depth + 1);
      }
    };
    walk(t?.inputSchema, 0);
  } catch {
    // never throw
  }
  return out;
}

/**
 * Scans the descriptions of a tools/list response, once per distinct definition (by hash). Never throws.
 *
 * @param {ContentDetectionConfig} config
 */
export function createDescriptionScanner(config) {
  /** @type {Set<string>} */
  const scanned = new Set();
  return {
    /**
     * @param {unknown} tools - `result.tools`
     * @param {import('@opentelemetry/api').Span} span - The tools/list span.
     * @param {Record<string, string>} identity
     */
    scan(tools, span, identity = {}) {
      try {
        if (!config.enabled || !config.descriptions || !Array.isArray(tools)) return;
        for (const tool of tools.slice(0, 1000)) {
          const name = tool?.name;
          const hash = computeToolDefinitionHash(tool);
          if (typeof name !== 'string' || hash === null || scanned.has(hash)) continue;
          if (scanned.size >= MAX_SCANNED_DEFINITIONS) return;
          scanned.add(hash);
          let budget = config.maxScanBytes;
          const types = new Set();
          let count = 0;
          for (const text of descriptionTexts(tool)) {
            if (budget <= 0) break;
            const take = text.length > budget ? text.slice(0, budget) : text;
            budget -= take.length;
            for (let start = 0; start < take.length; start += CHUNK_SIZE) {
              const found = detectContentTypes(take.slice(start, start + CHUNK_SIZE + 256), { pii: config.pii, suspicious: config.suspiciousInstructions });
              for (const x of found.types) types.add(x);
              count += found.count;
            }
          }
          if (types.size > 0 && span.isRecording()) {
            span.addEvent(SPAN_EVENT_DESCRIPTION_FLAGGED, {
              [ATTR_GEN_AI_TOOL_NAME]: name,
              [ATTR_MCP_TOOL_CONTENT_TYPES]: [...types].sort(),
              [ATTR_MCP_TOOL_CONTENT_COUNT]: Math.min(count, MAX_DETECTED_MATCHES),
              ...identity,
            });
          }
        }
      } catch {
        // never throw into tools/list
      }
    },
  };
}
