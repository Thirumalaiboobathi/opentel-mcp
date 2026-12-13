# ADR 035: Call-time tool integrity, pin metadata and the rug-pull composite

**Status:** Accepted (core 0.19.0, Python 0.3.0). Extends ADR 029.

## Context

ADR 029 hashes tool definitions at `tools/list` time. Nothing ties a later `tools/call` to that evidence, so a
dashboard cannot say "this call ran against a definition that no longer matches its pin", and an error that
follows a definition change cannot be joined to the change.

## Decision

1. **Hash once, look up per call.** The tracker already computes and keeps the hash of each listed definition
   (recomputed only when a `tools/list` response arrives). A `tools/call` span reads that cache. It never
   hashes. Call-time attributes are emitted when `toolIntegrity.enabled` is true (the feature that owns the
   evidence); they add no new option.
2. **Span attributes on every `tools/call`:** `mcp.tool.definition_hash` (when a hash is known) and
   `mcp.tool.pin_status` = `match | mismatch | unpinned | unknown_tool`. `unknown_tool` means a complete
   `tools/list` was seen and the name is not in it. If no complete listing has been observed yet, nothing is
   emitted, because "unknown" cannot be asserted. The event `mcp.tool.integrity.unknown_name` is added when the name is in
   neither the current listing nor the pins.
3. **Error join keys.** A failed call (isError or thrown) gets the event `mcp.tool.call.error` carrying
   `mcp.tool.pinned_hash` (when pinned) and `mcp.tool.observed_hash` (when known).
4. **Pin entries** are `"sha256:..."` (legacy) or `{ hash, pinnedAt?, note? }`. `pinnedAt` is an ISO-8601
   string. `mcp.tool.pin_age_ms` (now minus `pinnedAt`) is added to `pin_mismatch` events when `pinnedAt` exists.
   Dev mode prints a ready-to-save pins file with `pinnedAt`. `toolIntegrity.pinsFile` loads the versioned file
   (`docs/security/pins-format.md`), read once at startup.
5. **`mcp.tool.integrity.suspected_rug_pull`**, on the `tools/call` span. A tool is *armed* when a definition
   change or a pin mismatch is first reported for it. The first call after arming consumes the arm. The event
   fires only if that call failed with a validation/argument error (category `validation` or channel
   `protocol.input`) or an unknown-name error (channel `protocol.not_found`). Auth, timeout, network, upstream
   and other failures disarm silently. One event per change. It is a heuristic signal, not a verdict.
6. **Identity on integrity events:** `service.version` and `service.instance.id` are copied onto every
   `mcp.tool.integrity.*` event, so a dashboard can group hashes by replica. Source: the resource of a provider
   this library creates, else `OTEL_RESOURCE_ATTRIBUTES` / `OTEL_SERVICE_VERSION`. Dev-mode providers now use
   the SDK default detectors (env, process, host, service instance id) so those variables are respected.

## Consequences

Detects only; never blocks, never records arguments or results. If fingerprinting is disabled there is no failure
category, so the rug-pull event cannot fire (the other attributes still work).
