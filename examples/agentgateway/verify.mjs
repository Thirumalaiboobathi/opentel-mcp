/**
 * Calls tools through the gateway and checks: (a) gateway and server spans share a trace id, (b) the server span of
 * the isError call has the error attributes and fingerprint, (c) nothing recorded the arguments or results.
 * Spans are read from ./out/traces.jsonl (written by the collector). Skips with a message when no gateway answers.
 */
import { readFileSync, existsSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const URL_ = process.env.GATEWAY_URL ?? 'http://localhost:3000/mcp';
const OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'out', 'traces.jsonl');
const SENTINEL = 'arg-sentinel-7f3a';
const HEADERS = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };

async function rpc(body, sessionId) {
  const res = await fetch(URL_, { method: 'POST', headers: { ...HEADERS, ...(sessionId ? { 'mcp-session-id': sessionId } : {}) }, body: JSON.stringify(body), signal: AbortSignal.timeout(5000) });
  return { res, text: await res.text() };
}

let init;
try {
  init = await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'verify', version: '0' } } });
} catch (err) {
  console.log(`SKIP: no gateway answered at ${URL_} (${err.name}). Start it as in README.md, or set GATEWAY_URL.`);
  process.exit(0);
}
const sid = init.res.headers.get('mcp-session-id') ?? undefined;
await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' }, sid);
await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, sid);
await rpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'ok', arguments: { text: SENTINEL } } }, sid);
await rpc({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'fail', arguments: { text: SENTINEL } } }, sid);
await sleep(8000); // collector batch + file flush

if (!existsSync(OUT)) {
  console.log(`SKIP: ${OUT} not found; is the collector running with ./out mounted?`);
  process.exit(0);
}
const spans = [];
for (const line of readFileSync(OUT, 'utf8').split('\n').filter(Boolean)) {
  for (const rs of JSON.parse(line).resourceSpans ?? []) {
    const svc = rs.resource?.attributes?.find((a) => a.key === 'service.name')?.value?.stringValue;
    for (const ss of rs.scopeSpans ?? []) for (const s of ss.spans ?? []) spans.push({ ...s, service: svc });
  }
}
const attr = (s, k) => s.attributes?.find((a) => a.key === k)?.value;
const failed = [];
const check = (name, ok) => (console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`), ok || failed.push(name));

const serverFail = spans.find((s) => s.service === 'gateway-demo-server' && s.name === 'tools/call fail');
check('server span for the isError call was exported', Boolean(serverFail));
if (serverFail) {
  const others = spans.filter((s) => s.service !== 'gateway-demo-server' && s.traceId === serverFail.traceId);
  check('(a) a gateway span shares the server span\'s trace id', others.length > 0);
  check('(b) error.type = tool_error', attr(serverFail, 'error.type')?.stringValue === 'tool_error');
  check('(b) failure fingerprint present', Boolean(attr(serverFail, 'mcp.failure.fingerprint')?.stringValue));
}
const serverSpans = spans.filter((s) => s.service === 'gateway-demo-server');
check('(c) the server never recorded the arguments or results', !JSON.stringify(serverSpans).includes(SENTINEL) && !JSON.stringify(serverSpans).includes('connection refused'));
console.log('(c) gateway spans are not covered by this check: inspect the gateway\'s own attributes.');
process.exit(failed.length ? 1 : 0);
