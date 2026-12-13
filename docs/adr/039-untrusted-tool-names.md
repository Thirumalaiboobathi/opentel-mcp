# ADR 039: Untrusted tool names and the `auth_failures` counter

**Status:** Accepted (core 0.19.0, Python 0.3.0). Found in the v0.19 pre-release privacy audit.

## Problem

1. The tool name on a `tools/call` request is client-controlled. It was copied verbatim into the span name, the
   `gen_ai.tool.name` attribute, every metric label and several events. A client could therefore put free text
   (an email, a secret, an injection phrase, a megabyte of control characters) into telemetry, or mint unbounded
   metric label values. Tool arguments and results were never recorded; the name was the one request field that was.
2. `mcp.tool.auth_failures` counted only failures the classifier ranked `auth`. The classifier lists `validation`
   first, so "401 Unauthorized: invalid token" or `{status: 401, message: "Invalid token"}` ranked `validation` and
   was not counted.

## Decision

**Names.** A name is *known* when a `tools/list` response contained it (bounded at 10,000 names), or, before any
listing was seen, when it matches `^[A-Za-z0-9._:/@-]{1,128}$` (at most 256 distinct such names). Known names behave
exactly as before. An *unknown* name is replaced by the fixed placeholder `_unknown` in the span name, metric labels
and all events except `mcp.tool.integrity.unknown_name`. The `gen_ai.tool.name` span attribute and that event carry a
sanitized value (C0/C1 controls, line/paragraph separators, zero-width and bidi formatting characters, BOM removed;
at most 64 UTF-16 code units, never half a surrogate pair) plus `mcp.tool.name_hash`, the first 16 lowercase hex
characters of SHA-256 over the exact UTF-8 name, so repeated probes can be correlated without the text. Names are
recorded from `tools/list` regardless of which opt-in features are on; no span is added when nothing else listens.
The sanitized attribute can still contain up to 64 characters of attacker-chosen text; that is the accepted residue.

**Metric cardinality.** `METRIC_SAFE_ATTRIBUTES` is unchanged. The `gen_ai.tool.name` label is now bounded by the
server's own tool list (at most 10,000) plus 256 pre-listing names, plus one placeholder.

**Counter.** `mcp.tool.auth_failures` increments when (1) the classifier ranked the failure `auth`, or (2) it carries an explicit 401/403 on `status`, `statusCode` or `response.status`, whatever its category, or (3) it is auth-shaped (`isAuthShaped`, the same wording rules as the `auth` classifier) and not a genuine validation error. Genuine validation is a schema-validation class (`ZodError`, `ValidationError`, `JoiError`, `YupError`), a JSON-RPC invalid-params error (`code` -32602), or an explicit 400/422 status. The decision never looks at the category: the classifier lists `validation` first, so it ranks "401 Unauthorized: invalid token" `validation`, which is exactly the case to count. Requires fingerprinting (as before). The category, the fingerprint and every existing fixture output (including `auth.json`) are unchanged. One failure is counted at most once: each failure reaches exactly one count site. For an `isError` result the only evidence is the normalized message text, so message-only auth wording counts there.

## Consequences

Counts of `mcp.tool.auth_failures` can rise for servers whose auth failures were ranked `validation` or another category (message-only wording, or an explicit 401/403).
Dashboards and alerts keyed to it should be re-baselined. Shared fixtures `tool-name.json` and `auth-count.json`
pin both behaviors in JS and Python. The MCP SDK's own logging may still print the raw name; that is outside this
library.
