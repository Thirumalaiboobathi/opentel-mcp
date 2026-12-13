# Using opentel-mcp behind agentgateway

This is an integration guide, not an endorsement. `opentel-mcp` has no relationship with the agentgateway project;
it only describes how the two can be used together. Everything marked **unverified** was not confirmed against a
running gateway or the official documentation.

## What each layer sees

| Layer | Sees | Does not see |
|---|---|---|
| Gateway | HTTP and MCP traffic, per the gateway's own spans (the docs say traces include HTTP, MCP and LLM spans). | Whether the tool's own code failed in a way that still returned a successful JSON-RPC response (`isError: true`) unless it inspects bodies. |
| opentel-mcp, in the server | The tool call span, `isError` results as errors with a failure fingerprint, the tool definition hash at call time, pin status, and (opt-in) PII and suspicious-pattern types. Never arguments or results. | Anything that happened before the request reached the server. |

Use the gateway's trace for "did the request get there", and the server's for "what the tool did, and whether its
definition is the one you reviewed".

## What was verified, and from where

Verified from the official docs (agentgateway.dev, fetched while writing this):

- Standalone run: `agentgateway -f config.yaml`, with an MCP target `mcp: { host: http://localhost:3005/mcp/ }`
  under `mcp.targets`, a listener `mcp.port`, and a CORS policy that exposes `Mcp-Session-Id`
  ([Streamable HTTP Transport](https://agentgateway.dev/docs/local/main/integrations/mcp-servers/streamable-http)).
- Tracing is configured under `frontendPolicies.tracing` with `host` (OTLP endpoint, `localhost:4317` in the docs),
  `randomSampling`, and optionally `protocol: http`; tracing is off by default
  ([Set up and customize traces](https://agentgateway.dev/docs/standalone/latest/documentation/observability/traces/setup/)).
- The traces page describes how an inbound `traceparent` sampled flag affects sampling. It does **not** say whether
  or how a `traceparent` is passed on to the backend.

**Unverified:** that the gateway forwards trace context to an MCP backend at all, in which carrier (HTTP header,
`params._meta`, or both), and whether it keeps the caller's trace id or starts a new trace. Community write-ups
disagree and one reports version-dependent behavior, so test your version. The example's `verify.mjs` does exactly
that check. The gateway config in the example was **not run** where this guide was written (no gateway binary was
available), so treat it as a starting point, and the collector config as unverified too.

## What opentel-mcp reads (0.19.0)

A server span joins the caller's trace when a valid W3C `traceparent` arrives in either place:

1. `params._meta.traceparent` (and `tracestate`), as before ([ADR 017](../adr/017-trace-context-propagation.md)); or
2. the HTTP request header `traceparent` (and `tracestate`), new in 0.19.0 ([ADR 038](../adr/038-gateway-integration.md)).
   Before 0.19.0 an HTTP-only `traceparent` was ignored and the server span started a new trace. That was a real
   gap for any proxy that forwards headers but does not rewrite `_meta`.

`_meta` wins when both are valid. A malformed header is ignored. The server-side proof, over a real streamable HTTP
transport with no gateway, is
[`gateway-propagation.test.js`](../../packages/core/test/integration/gateway-propagation.test.js).

## Setup

See [`examples/agentgateway/`](../../examples/agentgateway/README.md): a two-tool server (`ok`, `fail` returning
`isError: true`), `agentgateway.yaml`, an OpenTelemetry Collector (compose) that fans spans out to a file and to the
`opentel-mcp-ui` dashboard, and `verify.mjs`.

1. Start the dashboard: `npx opentel-mcp-ui --port 4319`. It accepts OTLP/HTTP **JSON** only, so the gateway's
   export goes through the collector, which re-sends JSON (`otlphttp` with `encoding: json`).
2. Start the collector, the server (`OTLP_URL=http://localhost:4318/v1/traces node server.js`), then the gateway.
3. `node verify.mjs` calls `ok` and `fail` through the gateway and checks that a gateway span shares the server
   span's trace id, that the `fail` span has `error.type = tool_error` and a failure fingerprint, and that the
   server's spans contain neither the arguments nor the result text. Without a reachable gateway it prints `SKIP`
   and exits 0.

## Troubleshooting

- **Two traces, not one.** Check where the gateway puts the context. Send the same call straight to the server with
  `traceparent` as a header, then inside `_meta`; if both join, the gateway is not forwarding (or is replacing) it.
  A gateway that starts its own trace and rewrites `traceparent` gives the server span the gateway's trace id,
  which is expected, but the agent's span will then be in a different trace.
- **Server spans point at a parent that never arrives.** The gateway rewrote the span id but did not export a span
  (tracing off or sampled out on the gateway). Enable `frontendPolicies.tracing` with `randomSampling: true`.
- **Nothing in the dashboard.** The dashboard only parses OTLP JSON. Point the server's `exporterUrl` at it directly,
  or use the collector as in the example.
- **No `mcp.tool.pin_status`.** It needs `toolIntegrity: { enabled: true }` and at least one complete `tools/list`
  through that server instance. Behind a gateway that caches `tools/list`, the server may never see one: then no
  attribute is set (it is never guessed).
- **Stateless servers.** Each request may reach a different replica; the dashboard groups hashes by
  `service.instance.id`.

## Python

The Python package (0.3.0) applies the same rule: `_meta` first, then the HTTP `traceparent` header. The header
path is covered by a unit test of the recorder; it was **not** verified against a live streamable HTTP server or
gateway, and on mcp 2.x it reads `ctx.http.request.headers` on a best-effort basis (**unverified**).
