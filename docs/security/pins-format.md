# Pins file format (version 1)

A pins file records the tool definitions you reviewed. `opentel-mcp` compares what a server lists against it and
reports differences as telemetry (ADRs [029](../adr/029-tool-definition-integrity.md),
[035](../adr/035-call-time-integrity.md)). It never blocks a call. The file is plain JSON so a separate enforcement
layer (a gateway, a CI check, a proxy) can read the same file and decide what to do. Schema:
[`pins.schema.json`](pins.schema.json).

```json
{
  "version": 1,
  "pins": {
    "get_quote": {
      "hash": "sha256:5c95b6691da4153e7d523b1ba96336dc56bb500ec5a77e53021815906fb3873e",
      "pinnedAt": "2026-06-01T09:30:00.000Z",
      "note": "reviewed by security, ticket SEC-123"
    },
    "legacy_tool": "sha256:107c99c9bde6ba15d6eaca0e1b63aa30b4d6be9a5037d93b84bb04ece5ba5223"
  }
}
```

| Field | Meaning |
|---|---|
| `version` | Always `1`. A reader must reject other values. A new version number means a changed format, never a silent reinterpretation. |
| `pins` | Tool name → entry. At most 1000 are used. |
| entry | Either a bare `"sha256:<64 lowercase hex>"` (the legacy form, still accepted) or `{ "hash", "pinnedAt"?, "note"? }`. |
| `hash` | `sha256:` + hex SHA-256 of the canonical JSON of the tool's `name`, `title`, `description`, `inputSchema`, `outputSchema` and `annotations` (those present), keys sorted by UTF-16 code unit. Computed by `computeToolDefinitionHash()` (JS) or `compute_tool_definition_hash()` (Python); 93 shared vectors in [`conformance/cases/tool-hash.json`](../../conformance/cases/tool-hash.json) keep the two identical. |
| `pinnedAt` | When you pinned it. Strict ISO-8601 (`Z` or `±hh:mm` offset, or a bare date read as UTC). An invalid value is ignored with one warning and the pin still applies. With it, `pin_mismatch` events carry `mcp.tool.pin_age_ms`. |
| `note` | For people. At most 256 characters are kept. Never exported in telemetry. |

## Using it

JS: `toolIntegrity: { enabled: true, pinsFile: './tool-pins.json' }`. Python:
`tool_integrity={"enabled": True, "pins_file": "./tool-pins.json"}`. The file is read once, at startup. Inline
`pins` entries win over the file. A missing, unparsable or wrong-version file is ignored with one warning
(detection stays on, with nothing pinned). With `setupNodeSdk: true` / `setup_sdk=True`, the first complete
`tools/list` prints a ready-to-save pins file (with `pinnedAt`) to stderr; review it before you save it.

## For an external reader

Treat the file as untrusted input from your own filesystem: check `version === 1`, cap what you read, and compare
hashes as strings. Recompute a definition's hash with the algorithm in ADR 029 and compare it to `hash`; a tool
with no entry is "unpinned", not "bad". Hot reload is not part of v1 of the format or of this release.
