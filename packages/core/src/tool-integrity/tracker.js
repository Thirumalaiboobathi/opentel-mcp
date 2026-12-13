/**
 * @module tool-integrity/tracker
 *
 * Pure tool definition integrity tracking (ADR 029): no OTel, no MCP wiring. State is per server instance (not per
 * session; every session sees the same registry, ADR 010 Q4). Events are edge-triggered: they fire when a tool's
 * classification changes, so a persistent mismatch is reported once per distinct hash, not on every tools/list.
 */

import { computeToolDefinitionHash } from './hash.js';
import { MAX_TRACKED_TOOLS } from './config.js';
import {
  PIN_STATUS_MATCH,
  PIN_STATUS_MISMATCH,
  PIN_STATUS_UNPINNED,
  PIN_STATUS_UNKNOWN_TOOL,
} from './attributes.js';

/**
 * @typedef {{ name: string, attributes: Record<string, string> }} IntegrityEvent
 * @typedef {object} Observation
 * @property {{ kind: 'changed' | 'pin_mismatch' | 'added' | 'removed', tool: string, oldHash?: string, newHash?: string, expected?: string, actual?: string, pinAgeMs?: number }[]} findings
 * @property {string[]} violationTools - Tools that newly reported `changed` and/or `pin_mismatch` (once each).
 * @property {Record<string, string> | null} firstSnapshot - The hashes of the first observation that produced any; otherwise null.
 */

export class ToolIntegrityTracker {
  /** @type {Map<string, { first: string, last: string, reportedChanged: string | null, reportedPin: string | null, armed: boolean }>} */
  #tools = new Map();
  /** Tool names of the last COMPLETE (unpaginated) listing, or null before one has been seen. */
  /** @type {Set<string> | null} */
  #present = null;
  /** @type {Map<string, string>} */
  #current = new Map();
  #snapshotTaken = false;
  /** True once a complete (unpaginated) listing has been observed (ADR 035: only then can a name be "unknown"). */
  #listed = false;
  #pins;
  #pinMeta;
  #now;

  /**
   * @param {Map<string, string>} pins
   * @param {{ pinMeta?: Map<string, { pinnedAtMs?: number, note?: string }>, now?: () => number }} [options] - ADR 035:
   *   pin metadata, and an injectable clock (epoch ms) so pin age is testable and fixtures are deterministic.
   */
  constructor(pins, options = {}) {
    this.#pins = pins;
    this.#pinMeta = options.pinMeta ?? new Map();
    this.#now = options.now ?? Date.now;
  }

  /** Pin age in ms for `tool` now, or undefined when the pin has no `pinnedAt`. */
  #pinAge(tool) {
    const at = this.#pinMeta.get(tool)?.pinnedAtMs;
    return at === undefined ? undefined : Math.max(0, Math.round(this.#now() - at));
  }

  /**
   * ADR 035: the call-time view of one tool, from the hashes cached by tools/list. Never hashes. Never throws.
   *
   * @param {unknown} toolName
   * @returns {{ definitionHash?: string, pinStatus: string, pinnedHash?: string, unknownName: boolean } | null}
   *   `null` when no complete listing has been seen and the tool has no observed hash (nothing can be asserted).
   */
  lookup(toolName) {
    try {
      if (typeof toolName !== 'string') return null;
      const hash = this.#current.get(toolName);
      const pin = this.#pins.get(toolName);
      if (hash !== undefined) {
        const status = pin === undefined ? PIN_STATUS_UNPINNED : pin === hash ? PIN_STATUS_MATCH : PIN_STATUS_MISMATCH;
        return { definitionHash: hash, pinStatus: status, pinnedHash: pin, unknownName: false };
      }
      if (!this.#listed) return null;
      return { pinStatus: PIN_STATUS_UNKNOWN_TOOL, pinnedHash: pin, unknownName: pin === undefined };
    } catch {
      return null;
    }
  }

  /**
   * ADR 035: the first call after a definition change or pin mismatch is the only one that can raise a rug-pull
   * suspicion. Consumes that arm (one event per change). `failureKind` is `'validation'`, `'unknown_name'`, or
   * `null` for success and for every other kind of failure (auth, timeout, network, upstream...).
   *
   * @param {unknown} toolName
   * @param {'validation' | 'unknown_name' | null} failureKind
   * @returns {{ tool: string, pinnedHash: string, observedHash: string, pinAgeMs?: number, errorCategory: string } | null}
   */
  consumeCall(toolName, failureKind) {
    try {
      if (typeof toolName !== 'string') return null;
      const entry = this.#tools.get(toolName);
      if (!entry || !entry.armed) return null;
      entry.armed = false;
      if (failureKind === null) return null;
      const observed = this.#current.get(toolName) ?? entry.last;
      const out = { tool: toolName, pinnedHash: this.#pins.get(toolName) ?? entry.first, observedHash: observed, errorCategory: failureKind };
      const age = this.#pinAge(toolName);
      return age === undefined ? out : { ...out, pinAgeMs: age };
    } catch {
      return null;
    }
  }

  /**
   * Observes one tools/list response. Never throws.
   *
   * @param {unknown} tools - `result.tools`
   * @param {boolean} complete - True when this response is the whole listing (no cursor in, no nextCursor out).
   * @returns {Observation}
   */
  observe(tools, complete) {
    /** @type {Observation} */
    const out = { findings: [], violationTools: [], firstSnapshot: null };
    try {
      const list = Array.isArray(tools) ? tools : [];
      const seenNow = new Set();
      const limit = Math.min(list.length, MAX_TRACKED_TOOLS);
      for (let i = 0; i < limit; i++) {
        const tool = list[i];
        let name;
        try {
          name = tool?.name;
        } catch {
          continue;
        }
        if (typeof name !== 'string' || name.length === 0) continue;
        const hash = computeToolDefinitionHash(tool);
        if (hash === null) continue;
        seenNow.add(name);
        this.#current.set(name, hash);

        let entry = this.#tools.get(name);
        if (!entry) {
          if (this.#tools.size >= MAX_TRACKED_TOOLS) continue;
          entry = { first: hash, last: hash, reportedChanged: null, reportedPin: null, armed: false };
          this.#tools.set(name, entry);
        }

        let violated = false;
        if (hash !== entry.first) {
          if (hash !== entry.reportedChanged) {
            out.findings.push({ kind: 'changed', tool: name, oldHash: entry.first, newHash: hash });
            entry.reportedChanged = hash;
            violated = true;
          }
        } else {
          entry.reportedChanged = null;
        }

        const pin = this.#pins.get(name);
        if (pin !== undefined) {
          if (hash !== pin) {
            if (hash !== entry.reportedPin) {
              const pinAgeMs = this.#pinAge(name);
              out.findings.push({ kind: 'pin_mismatch', tool: name, expected: pin, actual: hash, ...(pinAgeMs !== undefined ? { pinAgeMs } : {}) });
              entry.reportedPin = hash;
              violated = true;
            }
          } else {
            entry.reportedPin = null;
          }
        }
        if (violated) {
          out.violationTools.push(name);
          entry.armed = true;
        } else if (hash === entry.first && (pin === undefined || hash === pin)) {
          entry.armed = false;
        }

        // Not in the previous complete listing (new, or back after being absent): added.
        if (complete && this.#present !== null && !this.#present.has(name)) {
          out.findings.push({ kind: 'added', tool: name, newHash: hash });
        }
        entry.last = hash;
      }

      if (complete) {
        this.#listed = true;
        if (this.#present !== null) {
          for (const name of this.#present) {
            if (!seenNow.has(name)) {
              out.findings.push({ kind: 'removed', tool: name, oldHash: this.#tools.get(name)?.last });
              this.#current.delete(name);
            }
          }
        }
        this.#present = seenNow;
      }

      if (!this.#snapshotTaken && complete && this.#current.size > 0) {
        this.#snapshotTaken = true;
        out.firstSnapshot = this.getHashes();
      }
    } catch {
      // never throw into tools/list
    }
    return out;
  }

  /** The current `{ toolName: hash }` map from the latest observations. */
  getHashes() {
    return Object.fromEntries(this.#current);
  }
}
