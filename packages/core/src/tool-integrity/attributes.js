/**
 * @module tool-integrity/attributes
 *
 * Span event names and attribute keys for tool definition integrity (ADR 029, v0.18.0). Events carry the tool
 * name and hashes only: never description, schema or annotation text.
 */

export const SPAN_EVENT_INTEGRITY_CHANGED = 'mcp.tool.integrity.changed';
export const SPAN_EVENT_INTEGRITY_PIN_MISMATCH = 'mcp.tool.integrity.pin_mismatch';
export const SPAN_EVENT_INTEGRITY_ADDED = 'mcp.tool.integrity.added';
export const SPAN_EVENT_INTEGRITY_REMOVED = 'mcp.tool.integrity.removed';

/** ADR 035 (v0.19.0): call-time evidence. */
export const SPAN_EVENT_INTEGRITY_UNKNOWN_NAME = 'mcp.tool.integrity.unknown_name';
export const SPAN_EVENT_INTEGRITY_SUSPECTED_RUG_PULL = 'mcp.tool.integrity.suspected_rug_pull';
export const SPAN_EVENT_TOOL_CALL_ERROR = 'mcp.tool.call.error';

export const ATTR_TOOL_DEFINITION_HASH = 'mcp.tool.definition_hash';
export const ATTR_TOOL_PIN_STATUS = 'mcp.tool.pin_status';
export const ATTR_TOOL_PINNED_HASH = 'mcp.tool.pinned_hash';
export const ATTR_TOOL_OBSERVED_HASH = 'mcp.tool.observed_hash';
export const ATTR_TOOL_PIN_AGE_MS = 'mcp.tool.pin_age_ms';
export const ATTR_MCP_TOOL_NAME_HASH = 'mcp.tool.name_hash';
export const ATTR_INTEGRITY_ERROR_CATEGORY = 'mcp.tool.integrity.error_category';
export const ATTR_SERVICE_VERSION = 'service.version';
export const ATTR_SERVICE_INSTANCE_ID = 'service.instance.id';

export const PIN_STATUS_MATCH = 'match';
export const PIN_STATUS_MISMATCH = 'mismatch';
export const PIN_STATUS_UNPINNED = 'unpinned';
export const PIN_STATUS_UNKNOWN_TOOL = 'unknown_tool';

export const ATTR_INTEGRITY_OLD_HASH = 'mcp.tool.integrity.old_hash';
export const ATTR_INTEGRITY_NEW_HASH = 'mcp.tool.integrity.new_hash';
export const ATTR_INTEGRITY_EXPECTED_HASH = 'mcp.tool.integrity.expected_hash';
export const ATTR_INTEGRITY_ACTUAL_HASH = 'mcp.tool.integrity.actual_hash';
export const ATTR_INTEGRITY_SEVERITY = 'mcp.tool.integrity.severity';
export const INTEGRITY_SEVERITY_HIGH = 'high';

/** Counter name; label: gen_ai.tool.name only. */
export const METRIC_INTEGRITY_VIOLATIONS = 'mcp.tool.integrity_violations';

/** @type {readonly string[]} */
export const INTEGRITY_EVENT_NAMES = Object.freeze([
  SPAN_EVENT_INTEGRITY_CHANGED,
  SPAN_EVENT_INTEGRITY_PIN_MISMATCH,
  SPAN_EVENT_INTEGRITY_ADDED,
  SPAN_EVENT_INTEGRITY_REMOVED,
  SPAN_EVENT_INTEGRITY_UNKNOWN_NAME,
  SPAN_EVENT_INTEGRITY_SUSPECTED_RUG_PULL,
]);
