# opentel-mcp behind a gateway

An `opentel-mcp` instrumented MCP server (`ok` succeeds, `fail` returns `isError: true`), a gateway config, a
collector, and a check that the gateway's spans and the server's spans share one trace. Guide:
[docs/integrations/agentgateway.md](../../docs/integrations/agentgateway.md). This is not an endorsed or partner setup.

```sh
npm install                      # from the repo root
mkdir -p examples/agentgateway/out
npx opentel-mcp-ui --port 4319   # terminal 1: the dashboard
docker compose -f examples/agentgateway/docker-compose.yaml up -d      # terminal 2: collector
OTLP_URL=http://localhost:4318/v1/traces node examples/agentgateway/server.js   # terminal 3: server on :3005
agentgateway -f examples/agentgateway/agentgateway.yaml                  # terminal 4: gateway on :3000
node examples/agentgateway/verify.mjs                                    # calls through the gateway and asserts
```

`verify.mjs` skips (exit 0, with a message) when no gateway answers on `GATEWAY_URL` (default
`http://localhost:3000/mcp`). The server-side half, "`traceparent` in, same trace ID out", runs in the core test
suite (`packages/core/test/integration/gateway-propagation.test.js`) without a gateway.
