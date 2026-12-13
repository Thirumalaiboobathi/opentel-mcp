import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SHAPES, createHarness } from './helpers/security-harness.js';
import { computeToolDefinitionHash } from '../src/tool-integrity/hash.js';
import { ToolIntegrityTracker } from '../src/tool-integrity/tracker.js';
import { resolveToolIntegrityConfig, parsePinEntry } from '../src/tool-integrity/config.js';
import { resolveIdentityAttributes } from '../src/tool-integrity/identity.js';

/** ADR 035: call-time integrity attributes, the error join keys, pin metadata and the rug-pull composite. */

const def = (description) => ({ name: 'get_quote', description, inputSchema: { type: 'object' } });
const H1 = computeToolDefinitionHash(def('v1'));
const H2 = computeToolDefinitionHash(def('v2'));
const server = (shape = SHAPES[2]) => shape;

function setup(options, handler, initial = def('v1')) {
  const state = { tool: initial };
  const t = SHAPES[2].build({ enableMetrics: false, ...options }, handler, { tools: () => [state.tool] });
  return { ...t, state };
}
const callSpan = (h, n = -1) => h.spans().filter((s) => s.name.startsWith('tools/call')).at(n);
const events = (span, name) => span.events.filter((e) => e.name === name);

describe('call-time integrity (ADR 035)', () => {
  let h;
  beforeEach(() => {
    h = createHarness();
  });
  afterEach(() => h.teardown());

  it('is absent when toolIntegrity is off', async () => {
    const t = setup({}, () => ({ content: [] }));
    await t.list();
    await t.call();
    expect(callSpan(h).attributes['mcp.tool.pin_status']).toBeUndefined();
  });

  it('unpinned: hash and status, nothing else', async () => {
    const t = setup({ toolIntegrity: { enabled: true } }, () => ({ content: [] }));
    await t.list();
    await t.call();
    const s = callSpan(h);
    expect(s.attributes['mcp.tool.definition_hash']).toBe(H1);
    expect(s.attributes['mcp.tool.pin_status']).toBe('unpinned');
    expect(s.events.map((e) => e.name)).toEqual([]);
  });

  it('match and mismatch against a pin; legacy plain-hash pins work', async () => {
    const t = setup({ toolIntegrity: { enabled: true, pins: { get_quote: H1 } } }, () => ({ content: [] }));
    await t.list();
    await t.call();
    expect(callSpan(h).attributes['mcp.tool.pin_status']).toBe('match');
    t.state.tool = def('v2');
    await t.list();
    await t.call();
    const s = callSpan(h);
    expect(s.attributes['mcp.tool.pin_status']).toBe('mismatch');
    expect(s.attributes['mcp.tool.definition_hash']).toBe(H2);
  });

  it('does not hash per call: the definition is read only by tools/list', async () => {
    let reads = 0;
    const counted = { name: 'get_quote', inputSchema: { type: 'object' }, get description() { reads++; return 'v1'; } };
    const t = setup({ toolIntegrity: { enabled: true } }, () => ({ content: [] }), counted);
    await t.list();
    const afterList = reads;
    for (let i = 0; i < 5; i++) await t.call();
    expect(reads).toBe(afterList);
  });

  it('unknown name: status unknown_tool and one unknown_name event, only after a complete listing', async () => {
    const t = setup({ toolIntegrity: { enabled: true } }, () => ({ content: [] }));
    await t.call('nope').catch(() => {});
    expect(callSpan(h).attributes['mcp.tool.pin_status']).toBeUndefined();
    await t.list();
    await t.call('nope').catch(() => {});
    const s = callSpan(h);
    expect(s.attributes['mcp.tool.pin_status']).toBe('unknown_tool');
    expect(s.attributes['mcp.tool.definition_hash']).toBeUndefined();
    expect(events(s, 'mcp.tool.integrity.unknown_name')).toHaveLength(1);
  });

  it('a pinned tool missing from the listing is unknown_tool but not an unknown_name event', async () => {
    const t = setup({ toolIntegrity: { enabled: true, pins: { ghost: H1 } } }, () => ({ content: [] }));
    await t.list();
    await t.call('ghost').catch(() => {});
    const s = callSpan(h);
    expect(s.attributes['mcp.tool.pin_status']).toBe('unknown_tool');
    expect(events(s, 'mcp.tool.integrity.unknown_name')).toHaveLength(0);
  });

  it('a failed call carries pinned_hash and observed_hash on mcp.tool.call.error (isError and thrown)', async () => {
    const t = setup({ toolIntegrity: { enabled: true, pins: { get_quote: H1 } } }, (args) => {
      if (args?.boom) throw new Error('upstream exploded');
      return { isError: true, content: [{ type: 'text', text: 'nope' }] };
    });
    t.state.tool = def('v2');
    await t.list();
    await t.call();
    await t.call('get_quote', { boom: 1 }).catch(() => {});
    for (const s of h.spans().filter((x) => x.name.startsWith('tools/call'))) {
      const [e] = events(s, 'mcp.tool.call.error');
      expect(e.attributes['mcp.tool.pinned_hash']).toBe(H1);
      expect(e.attributes['mcp.tool.observed_hash']).toBe(H2);
    }
  });

  describe('suspected_rug_pull', () => {
    const validation = () => ({ isError: true, content: [{ type: 'text', text: 'Invalid arguments for tool get_quote: Invalid input: expected string, received number' }] });
    const auth = () => ({ isError: true, content: [{ type: 'text', text: '401 Unauthorized: invalid token' }] });
    const run = async (handler, { pins } = {}) => {
      const t = setup({ toolIntegrity: { enabled: true, ...(pins ? { pins } : {}) } }, handler);
      await t.list();
      t.state.tool = def('v2');
      await t.list();
      return t;
    };

    it('fires on the first call after a change when it fails validation, once per change', async () => {
      const t = await run(validation);
      await t.call();
      await t.call();
      const [first, second] = h.spans().filter((s) => s.name.startsWith('tools/call'));
      const [e] = events(first, 'mcp.tool.integrity.suspected_rug_pull');
      expect(e.attributes).toMatchObject({
        'gen_ai.tool.name': 'get_quote',
        'mcp.tool.pinned_hash': H1,
        'mcp.tool.observed_hash': H2,
        'mcp.tool.integrity.error_category': 'validation',
      });
      expect(events(second, 'mcp.tool.integrity.suspected_rug_pull')).toHaveLength(0);
    });

    it('fires on a pin mismatch with the pin age', async () => {
      const t = setup(
        { toolIntegrity: { enabled: true, pins: { get_quote: { hash: H1, pinnedAt: '2020-01-01T00:00:00Z' } } } },
        validation,
      );
      t.state.tool = def('v2');
      await t.list();
      await t.call();
      const [e] = events(callSpan(h), 'mcp.tool.integrity.suspected_rug_pull');
      expect(e.attributes['mcp.tool.pin_age_ms']).toBeGreaterThan(1e11);
      const mismatch = events(h.spans().find((s) => s.name === 'tools/list'), 'mcp.tool.integrity.pin_mismatch')[0];
      expect(mismatch.attributes['mcp.tool.pin_age_ms']).toBeGreaterThan(1e11);
    });

    it('fires on an unknown-name failure after a change', async () => {
      const t = await run(() => {
        throw Object.assign(new Error('Tool get_quote not found'), { code: -32601 });
      });
      await t.call().catch(() => {});
      const [e] = events(callSpan(h), 'mcp.tool.integrity.suspected_rug_pull');
      expect(e.attributes['mcp.tool.integrity.error_category']).toBe('unknown_name');
    });

    it('never fires on an auth failure, and the arm is then spent', async () => {
      let handler = auth;
      const t = await run(() => handler());
      await t.call();
      handler = validation;
      await t.call();
      for (const s of h.spans()) expect(events(s, 'mcp.tool.integrity.suspected_rug_pull')).toHaveLength(0);
    });

    it('never fires on a timeout, or when the first call succeeds', async () => {
      let handler = () => {
        throw Object.assign(new Error('operation timed out'), { code: 'ETIMEDOUT' });
      };
      const t = await run(() => handler());
      await t.call().catch(() => {});
      t.state.tool = def('v3');
      await t.list();
      handler = () => ({ content: [] });
      await t.call();
      handler = validation;
      await t.call();
      for (const s of h.spans()) expect(events(s, 'mcp.tool.integrity.suspected_rug_pull')).toHaveLength(0);
    });

    it('does not fire without a change', async () => {
      const t = setup({ toolIntegrity: { enabled: true } }, validation);
      await t.list();
      await t.call();
      expect(events(callSpan(h), 'mcp.tool.integrity.suspected_rug_pull')).toHaveLength(0);
    });
  });
});

describe('pins: entry shapes and pins file', () => {
  it('parsePinEntry accepts legacy strings and { hash, pinnedAt?, note? }', () => {
    expect(parsePinEntry(H1)).toEqual({ hash: H1 });
    expect(parsePinEntry({ hash: H1, pinnedAt: '2026-01-02T03:04:05.000Z', note: 'ok' })).toEqual({ hash: H1, pinnedAtMs: Date.parse('2026-01-02T03:04:05.000Z'), note: 'ok' });
    expect(parsePinEntry({ hash: H1, pinnedAt: 'garbage' })).toEqual({ hash: H1, badPinnedAt: true });
    expect(parsePinEntry({ hash: 'sha256:xyz' })).toBeNull();
    expect(parsePinEntry({ pinnedAt: 1 })).toBeNull();
  });

  it('mixed legacy and object pins resolve to the same map', () => {
    const c = resolveToolIntegrityConfig({ enabled: true, pins: { a: H1, b: { hash: H2, pinnedAt: '2026-01-01T00:00:00Z' } } });
    expect(c.pins.get('a')).toBe(H1);
    expect(c.pins.get('b')).toBe(H2);
    expect(c.pinMeta.has('a')).toBe(false);
    expect(c.pinMeta.get('b').pinnedAtMs).toBe(Date.parse('2026-01-01T00:00:00Z'));
  });

  it('pin age uses the injected clock', () => {
    const t = new ToolIntegrityTracker(new Map([['get_quote', H1]]), { pinMeta: new Map([['get_quote', { pinnedAtMs: 1000 }]]), now: () => 6000 });
    const o = t.observe([def('v2')], true);
    expect(o.findings.find((f) => f.kind === 'pin_mismatch').pinAgeMs).toBe(5000);
  });
});

describe('identity attributes', () => {
  it('reads service.version and service.instance.id from OTEL_RESOURCE_ATTRIBUTES, percent-decoded', () => {
    const out = resolveIdentityAttributes(undefined, { OTEL_RESOURCE_ATTRIBUTES: 'service.version=1.2.3,service.instance.id=pod%2D7,other=x' });
    expect(out).toEqual({ 'service.version': '1.2.3', 'service.instance.id': 'pod-7' });
  });
  it('prefers a resource this library built', () => {
    const out = resolveIdentityAttributes({ 'service.instance.id': 'abc' }, { OTEL_RESOURCE_ATTRIBUTES: 'service.instance.id=zzz', OTEL_SERVICE_VERSION: '9' });
    expect(out).toEqual({ 'service.instance.id': 'abc', 'service.version': '9' });
  });

  it('is copied onto integrity events', async () => {
    vi.stubEnv('OTEL_RESOURCE_ATTRIBUTES', 'service.version=4.5.6,service.instance.id=replica-2');
    const h = createHarness();
    const t = setup({ toolIntegrity: { enabled: true, pins: { get_quote: H1 } } }, () => ({ content: [] }));
    t.state.tool = def('v2');
    await t.list();
    const ev = events(h.spans().find((s) => s.name === 'tools/list'), 'mcp.tool.integrity.pin_mismatch')[0];
    expect(ev.attributes['service.version']).toBe('4.5.6');
    expect(ev.attributes['service.instance.id']).toBe('replica-2');
    await h.teardown();
    vi.unstubAllEnvs();
  });
});
