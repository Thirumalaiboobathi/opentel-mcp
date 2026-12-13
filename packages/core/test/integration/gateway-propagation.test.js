import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createServer } from 'node:http';
import { trace, context } from '@opentelemetry/api';
import { NodeTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '../helpers/tracer-provider.js';
import { AsyncHooksContextManager } from '@opentelemetry/context-async-hooks';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { instrumentMcpServer } from '../../src/instrument.js';

/**
 * ADR 038: the server-side half of the gateway check, over a real streamable HTTP transport. A gateway in front of
 * the server may forward trace context as an HTTP `traceparent` header or inside `params._meta`; either must give
 * the server span the caller's trace id. No gateway is needed: the request is what a gateway would send.
 */
const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
const TP = `00-${TRACE_ID}-00f067aa0ba902b7-01`;
const SENTINEL = 'arg-sentinel-7f3a';

let exporter;
let provider;
let http;
let url;

beforeEach(async () => {
  exporter = new InMemorySpanExporter();
  provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
  const cm = new AsyncHooksContextManager().enable();
  context.setGlobalContextManager(cm);
  trace.setGlobalTracerProvider(provider);
  http = createServer(async (req, res) => {
    const mcp = new McpServer({ name: 'gw', version: '0' });
    instrumentMcpServer(mcp, { serviceName: 'gw', toolIntegrity: { enabled: true } });
    mcp.registerTool('ok', { inputSchema: { text: z.string().optional() } }, async () => ({ content: [{ type: 'text', text: 'fine' }] }));
    mcp.registerTool('fail', { inputSchema: { text: z.string().optional() } }, async () => ({ isError: true, content: [{ type: 'text', text: 'upstream lookup failed: connection refused' }] }));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => void transport.close());
    await mcp.connect(transport);
    await transport.handleRequest(req, res);
  });
  await new Promise((r) => http.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${http.address().port}/mcp`;
});

afterEach(async () => {
  await new Promise((r) => http.close(r));
  await provider.shutdown();
  trace.disable();
  context.disable();
});

const post = (body, headers = {}) =>
  fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers }, body: JSON.stringify(body) });
const callBody = (name, meta) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: { text: SENTINEL }, ...(meta ? { _meta: meta } : {}) } });
const toolSpan = (name) => exporter.getFinishedSpans().find((s) => s.name === `tools/call ${name}`);

describe('trace context through a streamable HTTP transport (ADR 038)', () => {
  it('HTTP traceparent header only: same trace id', async () => {
    await (await post(callBody('ok'), { traceparent: TP })).text();
    expect(toolSpan('ok').spanContext().traceId).toBe(TRACE_ID);
    expect(toolSpan('ok').parentSpanContext.spanId).toBe('00f067aa0ba902b7');
  });

  it('_meta.traceparent only: same trace id', async () => {
    await (await post(callBody('ok', { traceparent: TP }))).text();
    expect(toolSpan('ok').spanContext().traceId).toBe(TRACE_ID);
  });

  it('_meta wins over the header when both are valid', async () => {
    const other = `00-${'a'.repeat(32)}-${'b'.repeat(16)}-01`;
    await (await post(callBody('ok', { traceparent: TP }), { traceparent: other })).text();
    expect(toolSpan('ok').spanContext().traceId).toBe(TRACE_ID);
  });

  it('a malformed header is ignored (new root trace)', async () => {
    await (await post(callBody('ok'), { traceparent: 'nope' })).text();
    expect(toolSpan('ok').spanContext().traceId).not.toBe(TRACE_ID);
  });

  it('isError call: error attributes and fingerprint, and nothing records arguments or results', async () => {
    await (await post(callBody('fail'), { traceparent: TP })).text();
    const s = toolSpan('fail');
    expect(s.spanContext().traceId).toBe(TRACE_ID);
    expect(s.attributes['error.type']).toBe('tool_error');
    expect(s.attributes['mcp.failure.fingerprint']).toMatch(/^[0-9a-f]{16}$/);
    const dump = JSON.stringify(exporter.getFinishedSpans().map((x) => ({ a: x.attributes, e: x.events })));
    expect(dump).not.toContain(SENTINEL);
    expect(dump).not.toContain('connection refused');
  });
});
