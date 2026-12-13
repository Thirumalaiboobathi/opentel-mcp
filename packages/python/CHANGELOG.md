# Changelog

## 0.3.0

Parity with core 0.19.0 (ADRs 035 to 039), conformance contract v3. Detection only; no tool arguments or results are
recorded. Everything new is off by default except the call-time integrity attributes and events, which are on
whenever `tool_integrity` is enabled.

### Added

* Call-time integrity: `mcp.tool.definition_hash`, `mcp.tool.pin_status`, `mcp.tool.integrity.unknown_name`,
  `mcp.tool.call.error`, `mcp.tool.pin_age_ms`, `mcp.tool.integrity.suspected_rug_pull`; identity attributes on
  integrity events.
* Pins as `{"hash", "pinnedAt", "note"}` and `pins_file`; dev mode prints a pins file.
* `caller_identity` (`mcp.caller.id_hash`) and `content_detection` (`mcp.tool.content.*`,
  `mcp.tool.description.flagged`).
* HTTP `traceparent` header fallback when `_meta` has none (unit-tested only).
* Passes the same 287 new shared fixtures as core.
* Untrusted tool names (ADR 039): an unlisted `tools/call` name becomes `_unknown` in the span name, metric labels and
  events; `gen_ai.tool.name` and `mcp.tool.integrity.unknown_name` carry only a sanitized value (at most 64
  characters) plus `mcp.tool.name_hash`.

### Changed

* `mcp.tool.auth_failures` can count more (ADR 039). It counts a failure when the classifier ranked it `auth`, or it carries an explicit `401`/`403` (`status`, `statusCode` or `response.status`) whatever its category, or it is auth-shaped and not a genuine validation error. Genuine validation means a schema-validation class (`ZodError`, `ValidationError`, `JoiError`, `YupError`), a JSON-RPC invalid-params error (`code` -32602), or an explicit `400`/`422` status. The category is not consulted, so a message-only `401 Unauthorized: invalid token` or a generic `Error("Forbidden: scope x is required")` counts, while a `ZodError` saying "access denied" and a `422` with auth-looking wording do not. Category and fingerprint are unchanged. Re-baseline any alert on this counter.
* Dev mode adds a random `service.instance.id` to its resource when none is configured.

### Compatibility

* Needs no particular core or dashboard version: it exports standard OTLP. With `opentel-mcp-ui` 0.5.0 the new
  Security panel sections work; with 0.4.x the spans are ingested and the new events it does not know are not shown.

## 0.2.0

Security observability, matching core 0.18 (ADRs 029 to 032; Python amendment in ADR 028). Conformance contract v2.
Every new feature is opt-in except the auth failure counter, which is always on (as in JS). No metric label key was
added, and nothing here records tool arguments, result content, description or schema text, or matched secret text.

### Security

* **Tool definition integrity** (`tool_integrity={"enabled": True, "pins": {...}}`): hashes every tool definition from
  `tools/list` (`sha256:` + 64 hex over the canonical JSON of name, title, description, input/output schema,
  annotations), byte-identical with the JS package (93 shared vectors: UTF-16 key order, ECMAScript number
  formatting, `__proto__`, ...). Edge-triggered `mcp.tool.integrity.changed` / `.pin_mismatch` / `.added` /
  `.removed` span events and the `mcp.tool.integrity_violations` counter. New: `compute_tool_definition_hash()`,
  `server.get_tool_integrity_hashes()`, and in dev mode a `pins` snippet printed once to stderr. On mcp 1.x (and on
  2.x without the SDK's tracing middleware) a minimal `tools/list` span is started to hold the events, only when the
  option is on.
* **Secret leak detection in tool output** (`secret_leak_detection={"enabled": True, "max_scan_bytes": 65536}`):
  `mcp.tool.secret_leak.detected` / `.types` / `.count` / `.scan_truncated` and the `mcp.tool.secret_leaks` counter.
  The budget is in UTF-16 code units (like JS), scanned in bounded windows. A leak never changes the span status.
* **Sensitive tool auditing** (`sensitive_tools=["delete_*", "send_email"]`): `mcp.tool.sensitive` and one
  `mcp.audit.sensitive_call` event (outcome, `mcp.tool.duration_ms`, failure category) per call, on every path.
  Linear-time matching, no regular expressions.
* **Auth failure counter**: `mcp.tool.auth_failures` (label: tool name), +1 per failed call classified `auth`;
  needs `fingerprinting=True`.
* Not in Python yet: clock skew (needs staleness detection, deferred).

### Internal

* Shared conformance suite: the contract has its own `contractVersion` (now 2) instead of the core version; six new
  fixture files generated from the JS implementation (`tool-hash`, `secret-types`, `secret-scan`, `auth`,
  `sensitive-tools`, `integrity-tracker`).
* README: "Security observability" section with a runnable example and the limits.

## 0.1.0

First release of the Python port (ADR 028). Contract: core 0.17.0.

* `instrument_mcp_server()` for the low-level `Server`, `FastMCP` (mcp 1.x) and `MCPServer` (mcp 2.x); `mcp>=1.25,<3`.
* `tools/call` span, silent-failure detection, fingerprints / categories / channel, four core metrics.
* `error_recording` modes (`full`, `normalized`, `none`), redactor, secret scrubbing, length caps.
* mcp 2.x: `sdk_tracing="replace"` (default) or `"enrich"`, exactly one `tools/call` span, cause capture for
  `UnexpectedToolError`.
* Dev mode (`setup_sdk=True`): stderr exporters, OTLP/HTTP JSON to `opentel-mcp-ui`, flush on exit.
* Deferred: validation paths, unactionable errors, staleness, thrash, schema drift, resources/prompts, cost.
