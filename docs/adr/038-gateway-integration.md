# ADR 038: Gateway integration (agentgateway) example and guide

**Status:** Accepted (core 0.19.0). Documentation, an example and a test; no new runtime code unless the test
finds a real propagation bug.

## Decision

Ship `examples/agentgateway/` and `docs/integrations/agentgateway.md`. Only configuration verified against the
gateway's own documentation or repository is presented as fact; anything else is marked "unverified".
The trace-context path is checked at the server (traceparent in, same trace id out) in `_meta` (ADR 017) and,
where the gateway forwards it, as an HTTP `traceparent` header. If an HTTP header is the only carrier a gateway
uses, the library must read it; that is fixed only if the test shows a real gap. The guide claims no partnership
or endorsement.
