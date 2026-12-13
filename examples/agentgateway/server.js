/**
 * A tiny streamable-HTTP MCP server instrumented with opentel-mcp, meant to sit behind a gateway.
 * Tools: `ok` (succeeds) and `fail` (returns isError: true). Neither records its arguments or results.
 *
 *   PORT=3005 OTLP_URL=http://localhost:4318/v1/traces node server.js
 */
import { createServer } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { instrumentMcpServer } from 'opentel-mcp';

const port = Number(process.env.PORT ?? 3005);
const exporterUrl = process.env.OTLP_URL; // e.g. the collector, or http://localhost:4319/v1/traces (opentel-mcp-ui)

function build() {
  const mcp = new McpServer({ name: 'gateway-demo', version: '0.1.0' });
  instrumentMcpServer(mcp, {
    serviceName: 'gateway-demo-server',
    setupNodeSdk: Boolean(exporterUrl),
    ...(exporterUrl ? { exporterUrl } : {}),
    toolIntegrity: { enabled: true },
  });
  mcp.registerTool('ok', { description: 'Always succeeds', inputSchema: { text: z.string().optional() } }, async () => ({
    content: [{ type: 'text', text: 'fine' }],
  }));
  mcp.registerTool('fail', { description: 'Always returns isError: true', inputSchema: { text: z.string().optional() } }, async () => ({
    isError: true,
    content: [{ type: 'text', text: 'upstream lookup failed: connection refused' }],
  }));
  return mcp;
}

const http = createServer(async (req, res) => {
  if (!req.url?.startsWith('/mcp')) {
    res.writeHead(404).end();
    return;
  }
  // Stateless: a fresh server + transport per request.
  const mcp = build();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on('close', () => {
    transport.close();
    mcp.close();
  });
  await mcp.connect(transport);
  await transport.handleRequest(req, res);
});
http.listen(port, () => console.error(`gateway-demo-server listening on http://localhost:${port}/mcp`));
