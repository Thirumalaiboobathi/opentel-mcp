/**
 * @module tool-integrity/emitter
 *
 * OTel emission for tool definition integrity (ADR 029): span events on the active tools/list span, and the
 * `mcp.tool.integrity_violations` counter (label: gen_ai.tool.name only). Never throws. Tool names and hashes
 * only: no description, schema or annotation text.
 */

import { trace, metrics } from '@opentelemetry/api';
import { ATTR_GEN_AI_TOOL_NAME } from '../attributes.js';
import {
  SPAN_EVENT_INTEGRITY_CHANGED,
  SPAN_EVENT_INTEGRITY_PIN_MISMATCH,
  SPAN_EVENT_INTEGRITY_ADDED,
  SPAN_EVENT_INTEGRITY_REMOVED,
  SPAN_EVENT_INTEGRITY_UNKNOWN_NAME,
  SPAN_EVENT_INTEGRITY_SUSPECTED_RUG_PULL,
  SPAN_EVENT_TOOL_CALL_ERROR,
  ATTR_TOOL_DEFINITION_HASH,
  ATTR_TOOL_PIN_STATUS,
  ATTR_TOOL_PINNED_HASH,
  ATTR_TOOL_OBSERVED_HASH,
  ATTR_TOOL_PIN_AGE_MS,
  ATTR_MCP_TOOL_NAME_HASH,
  ATTR_INTEGRITY_ERROR_CATEGORY,
  ATTR_INTEGRITY_OLD_HASH,
  ATTR_INTEGRITY_NEW_HASH,
  ATTR_INTEGRITY_EXPECTED_HASH,
  ATTR_INTEGRITY_ACTUAL_HASH,
  ATTR_INTEGRITY_SEVERITY,
  INTEGRITY_SEVERITY_HIGH,
  METRIC_INTEGRITY_VIOLATIONS,
} from './attributes.js';

/**
 * @param {string} packageVersion
 * @param {boolean} enableMetrics
 * @param {Record<string, string>} [identity] - ADR 035: `service.version` / `service.instance.id`, copied onto
 *   every integrity event.
 */
export function createToolIntegrityEmitter(packageVersion, enableMetrics, identity = {}) {
  const violations = enableMetrics
    ? metrics.getMeter('opentel-mcp', packageVersion).createCounter(METRIC_INTEGRITY_VIOLATIONS, {
        description:
          'Number of tools whose definition changed since first seen or no longer matches a configured pin (ADR 029). Detection only.',
      })
    : null;

  return {
    /**
     * ADR 035: call-time evidence on the tools/call span. Attributes first (every call), events after. Never throws.
     *
     * @param {import('@opentelemetry/api').Span} span
     * @param {string} toolName
     * @param {ReturnType<import('./tracker.js').ToolIntegrityTracker['lookup']>} view
     * @param {string} [nameHash] - SHA-256 prefix of the exact name; present only for names the server never listed
     */
    annotateCall(span, toolName, view, nameHash) {
      try {
        if (!view || !span.isRecording()) return;
        if (view.definitionHash) span.setAttribute(ATTR_TOOL_DEFINITION_HASH, view.definitionHash);
        span.setAttribute(ATTR_TOOL_PIN_STATUS, view.pinStatus);
        if (view.unknownName) {
          span.addEvent(SPAN_EVENT_INTEGRITY_UNKNOWN_NAME, {
            [ATTR_GEN_AI_TOOL_NAME]: toolName,
            ...(nameHash ? { [ATTR_MCP_TOOL_NAME_HASH]: nameHash } : {}),
            ...identity,
          });
        }
      } catch {
        // never throw
      }
    },

    /**
     * ADR 035: the join keys for a failed call. Attributes are hashes only.
     *
     * @param {import('@opentelemetry/api').Span} span
     * @param {string} toolName
     * @param {ReturnType<import('./tracker.js').ToolIntegrityTracker['lookup']>} view
     */
    recordCallError(span, toolName, view) {
      try {
        if (!view || !span.isRecording() || (!view.definitionHash && !view.pinnedHash)) return;
        /** @type {Record<string, string>} */
        const attrs = { [ATTR_GEN_AI_TOOL_NAME]: toolName, ...identity };
        if (view.pinnedHash) attrs[ATTR_TOOL_PINNED_HASH] = view.pinnedHash;
        if (view.definitionHash) attrs[ATTR_TOOL_OBSERVED_HASH] = view.definitionHash;
        span.addEvent(SPAN_EVENT_TOOL_CALL_ERROR, attrs);
      } catch {
        // never throw
      }
    },

    /**
     * ADR 035: the composite rug-pull event.
     *
     * @param {import('@opentelemetry/api').Span} span
     * @param {NonNullable<ReturnType<import('./tracker.js').ToolIntegrityTracker['consumeCall']>>} finding
     */
    recordRugPull(span, finding) {
      try {
        if (!span.isRecording()) return;
        /** @type {Record<string, string | number>} */
        const attrs = {
          [ATTR_GEN_AI_TOOL_NAME]: finding.tool,
          [ATTR_TOOL_PINNED_HASH]: finding.pinnedHash,
          [ATTR_TOOL_OBSERVED_HASH]: finding.observedHash,
          [ATTR_INTEGRITY_ERROR_CATEGORY]: finding.errorCategory,
          [ATTR_INTEGRITY_SEVERITY]: INTEGRITY_SEVERITY_HIGH,
          ...identity,
        };
        if (typeof finding.pinAgeMs === 'number') attrs[ATTR_TOOL_PIN_AGE_MS] = finding.pinAgeMs;
        span.addEvent(SPAN_EVENT_INTEGRITY_SUSPECTED_RUG_PULL, attrs);
      } catch {
        // never throw
      }
    },

    /**
     * @param {import('./tracker.js').Observation} observation
     * @param {import('@opentelemetry/api').Span} [explicitSpan] - The tools/list span. Passed in rather than read
     *   from the active context, so events land on it even where the host registered no context manager.
     */
    emit(observation, explicitSpan) {
      try {
        for (const tool of observation.violationTools) {
          try {
            violations?.add(1, { [ATTR_GEN_AI_TOOL_NAME]: tool });
          } catch {
            // never throw
          }
        }
      } catch {
        // never throw
      }
      try {
        const span = explicitSpan ?? trace.getActiveSpan();
        if (!span || !span.isRecording()) return;
        for (const f of observation.findings) {
          try {
            /** @type {Record<string, string>} */
            const attrs = { [ATTR_GEN_AI_TOOL_NAME]: f.tool, ...identity };
            let name;
            if (f.kind === 'changed') {
              name = SPAN_EVENT_INTEGRITY_CHANGED;
              attrs[ATTR_INTEGRITY_OLD_HASH] = /** @type {string} */ (f.oldHash);
              attrs[ATTR_INTEGRITY_NEW_HASH] = /** @type {string} */ (f.newHash);
            } else if (f.kind === 'pin_mismatch') {
              name = SPAN_EVENT_INTEGRITY_PIN_MISMATCH;
              attrs[ATTR_INTEGRITY_EXPECTED_HASH] = /** @type {string} */ (f.expected);
              attrs[ATTR_INTEGRITY_ACTUAL_HASH] = /** @type {string} */ (f.actual);
              attrs[ATTR_INTEGRITY_SEVERITY] = INTEGRITY_SEVERITY_HIGH;
              if (typeof f.pinAgeMs === 'number') attrs[ATTR_TOOL_PIN_AGE_MS] = f.pinAgeMs;
            } else if (f.kind === 'added') {
              name = SPAN_EVENT_INTEGRITY_ADDED;
              attrs[ATTR_INTEGRITY_NEW_HASH] = /** @type {string} */ (f.newHash);
            } else {
              name = SPAN_EVENT_INTEGRITY_REMOVED;
              if (f.oldHash) attrs[ATTR_INTEGRITY_OLD_HASH] = f.oldHash;
            }
            span.addEvent(name, attrs);
          } catch {
            // never throw
          }
        }
      } catch {
        // never throw
      }
    },
  };
}

/**
 * The dev-mode pins file (setupNodeSdk: true), written once to stderr (never stdout: stdio transports use it).
 * It is a version 1 pins document (docs/security/pins-format.md) with `pinnedAt`, ready to save and load with
 * `toolIntegrity.pinsFile`.
 *
 * @param {Record<string, string>} hashes
 * @param {() => number} [now] - epoch ms; injectable for tests.
 * @returns {string}
 */
export function formatPinsSnippet(hashes, now = Date.now) {
  const pinnedAt = new Date(now()).toISOString();
  const pins = {};
  for (const name of Object.keys(hashes).sort()) pins[name] = { hash: hashes[name], pinnedAt };
  return (
    '[opentel-mcp] toolIntegrity: current tool definition hashes. Save this as a pins file and pass its path as\n' +
    '  toolIntegrity: { enabled: true, pinsFile: "./tool-pins.json" }\n' +
    JSON.stringify({ version: 1, pins }, null, 2) +
    '\n'
  );
}
