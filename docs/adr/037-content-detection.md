# ADR 037: Report-only PII and suspicious-pattern detection

**Status:** Accepted (core 0.19.0, Python 0.3.0). Extends ADR 030.

## Decision

`contentDetection: { enabled, pii?: bool, suspiciousInstructions?: bool, descriptions?: bool }` (Python
`content_detection`). Off by default; every sub-option defaults on once `enabled` is true.

* PII types: `email`, `phone`, `card_number` (13-19 digits, Luhn-valid, optional space/dash grouping).
  Instruction patterns: type `suspicious_pattern` (conservative phrases such as "ignore previous instructions",
  "disregard the above", "do not tell the user"). The label is a signal, not a verdict.
* Applied to tool result text (`mcp.tool.content.types` / `.count`) and, at `tools/list` time, to tool
  descriptions (event `mcp.tool.description.flagged` with tool name, types, count).
* Only types and counts are recorded. Matched text, position and context never are. Never blocks.
* Scanning reuses the ADR 030 windowing and budget (`secretLeakDetection.maxScanBytes` default, 64 KiB).
* Description scanning is cached per definition hash: scanned once per definition change.
* Patterns live in `conformance/patterns.json` so Python is checked against JS. Fixtures cover hits and near-misses.
