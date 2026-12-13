import type { SerializedSpan } from '../../src/types.d.ts';
import { isToolCallSpan } from './method';

/**
 * Derives the Security panel (ADR 033) from spans the dashboard already holds. Reads only the opentel-mcp core
 * 0.18.0 security attributes and whitelisted events; older cores set none of them, and then {@link
 * deriveSecurity} reports nothing and the panel is not rendered. Everything returned is plain data: the panel
 * renders it as text only.
 */

export const ATTR_SECRET_LEAK_DETECTED = 'mcp.tool.secret_leak.detected';
export const ATTR_SECRET_LEAK_TYPES = 'mcp.tool.secret_leak.types';
export const ATTR_CLOCK_SKEW_MS = 'mcp.tool.freshness.clock_skew_ms';
export const ATTR_SENSITIVE = 'mcp.tool.sensitive';
const EVENT_AUDIT = 'mcp.audit.sensitive_call';
const EVENT_RUG_PULL = 'mcp.tool.integrity.suspected_rug_pull';
const EVENT_UNKNOWN_NAME = 'mcp.tool.integrity.unknown_name';
const EVENT_DESCRIPTION_FLAGGED = 'mcp.tool.description.flagged';
export const ATTR_PIN_STATUS = 'mcp.tool.pin_status';
export const ATTR_DEFINITION_HASH = 'mcp.tool.definition_hash';
export const ATTR_INSTANCE_ID = 'service.instance.id';
export const ATTR_CONTENT_TYPES = 'mcp.tool.content.types';
export const ATTR_CONTENT_COUNT = 'mcp.tool.content.count';
const TOOL = 'gen_ai.tool.name';

/** At least this many auth failures for one tool within {@link BURST_WINDOW_MS} is a burst. Not configurable. */
export const BURST_THRESHOLD = 5;
export const BURST_WINDOW_MS = 60_000;

export type IntegrityKind = 'changed' | 'pin_mismatch' | 'added' | 'removed';

export interface IntegrityFinding {
  kind: IntegrityKind;
  tool: string;
  /** Old hash (changed/removed) or expected hash (pin_mismatch). */
  before?: string;
  /** New hash (changed/added) or actual hash (pin_mismatch). */
  after?: string;
  atMs: number;
  /** ADR 035: milliseconds between `pinnedAt` and the mismatch, when the pin carried a `pinnedAt`. */
  pinAgeMs?: number;
}
export type PinStatus = 'match' | 'mismatch' | 'unpinned' | 'unknown_tool';
export interface PinRow {
  tool: string;
  counts: Record<PinStatus, number>;
}
export interface RugPullRow {
  tool: string;
  pinned?: string;
  observed?: string;
  category?: string;
  pinAgeMs?: number;
  atMs: number;
}
export interface CallerRow {
  tool: string;
  caller: string;
  calls: number;
}
export interface ContentRow {
  tool: string;
  /** Tool results with a detection. */
  results: number;
  /** Total matches reported (a magnitude, not distinct values). */
  matches: number;
  types: string[];
  /** Definitions whose description was flagged at tools/list time. */
  descriptionFlags: number;
}
export interface ReplicaGroup {
  hash: string;
  instances: string[];
}
export interface ReplicaRow {
  tool: string;
  groups: ReplicaGroup[];
  /** True when more than one distinct hash is reported for the tool. */
  disagree: boolean;
}
export interface LeakRow {
  tool: string;
  calls: number;
  types: string[];
}
export interface AuthRow {
  tool: string;
  failures: number;
  burst: boolean;
}
export interface SensitiveRow {
  tool: string;
  success: number;
  silentFailure: number;
  error: number;
}
export interface SkewRow {
  tool: string;
  calls: number;
  maxMs: number;
}
export interface SecurityData {
  integrity: IntegrityFinding[];
  leaks: LeakRow[];
  auth: AuthRow[];
  sensitive: SensitiveRow[];
  skew: SkewRow[];
  pins: PinRow[];
  rugPulls: RugPullRow[];
  callers: CallerRow[];
  content: ContentRow[];
  replicas: ReplicaRow[];
  /** False when no span carries any security signal (then the panel renders nothing). */
  any: boolean;
}

const MAX_TOOL_LENGTH = 128;
const SECRET_TYPE = /^[a-z_]{1,32}$/;
const CONTENT_TYPE = /^[a-z_]{1,32}$/;
const PIN_STATUSES: readonly PinStatus[] = ['match', 'mismatch', 'unpinned', 'unknown_tool'];
const MAX_ID_LENGTH = 64;
const INTEGRITY_KINDS: Record<string, IntegrityKind> = {
  'mcp.tool.integrity.changed': 'changed',
  'mcp.tool.integrity.pin_mismatch': 'pin_mismatch',
  'mcp.tool.integrity.added': 'added',
  'mcp.tool.integrity.removed': 'removed',
};

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const toolOf = (span: SerializedSpan): string => (span.toolName ?? 'unknown').slice(0, MAX_TOOL_LENGTH);

/** First 12 characters of the hash after its `sha256:` prefix. The full hash is never shown. */
export function hashPrefix(hash: string | undefined): string {
  if (!hash) return '—';
  const body = hash.startsWith('sha256:') ? hash.slice('sha256:'.length) : hash;
  return body.slice(0, 12);
}

/** True when `times` (sorted ascending) has {@link BURST_THRESHOLD} entries inside one {@link BURST_WINDOW_MS} window. */
export function hasBurst(times: number[]): boolean {
  for (let i = 0; i + BURST_THRESHOLD - 1 < times.length; i++) {
    if ((times[i + BURST_THRESHOLD - 1] ?? Infinity) - (times[i] ?? 0) <= BURST_WINDOW_MS) return true;
  }
  return false;
}

export function deriveSecurity(spans: SerializedSpan[]): SecurityData {
  const integrity: IntegrityFinding[] = [];
  const leaks = new Map<string, { calls: number; types: Set<string> }>();
  const authTimes = new Map<string, number[]>();
  const sensitive = new Map<string, SensitiveRow>();
  const skew = new Map<string, SkewRow>();
  const pins = new Map<string, PinRow>();
  const rugPulls: RugPullRow[] = [];
  const callers = new Map<string, CallerRow>();
  const content = new Map<string, { results: number; matches: number; types: Set<string>; descriptionFlags: number }>();
  // tool -> instance -> latest { hash, at }
  const latest = new Map<string, Map<string, { hash: string; at: number }>>();
  const contentRow = (tool: string) => {
    const row = content.get(tool) ?? { results: 0, matches: 0, types: new Set<string>(), descriptionFlags: 0 };
    content.set(tool, row);
    return row;
  };

  for (const span of spans) {
    const attrs = span.attributes ?? {};
    for (const event of span.events ?? []) {
      const a = event.attributes ?? {};
      const kind = INTEGRITY_KINDS[event.name];
      if (kind) {
        const before = kind === 'pin_mismatch' ? str(a['mcp.tool.integrity.expected_hash']) : str(a['mcp.tool.integrity.old_hash']);
        const after = kind === 'pin_mismatch' ? str(a['mcp.tool.integrity.actual_hash']) : str(a['mcp.tool.integrity.new_hash']);
        const pinAgeMs = kind === 'pin_mismatch' ? num(a['mcp.tool.pin_age_ms']) : undefined;
        integrity.push({ kind, tool: (str(a[TOOL]) ?? 'unknown').slice(0, MAX_TOOL_LENGTH), before, after, atMs: num(event.timeMs) ?? span.startTimeMs, ...(pinAgeMs !== undefined ? { pinAgeMs } : {}) });
      } else if (event.name === EVENT_RUG_PULL) {
        rugPulls.push({
          tool: (str(a[TOOL]) ?? toolOf(span)).slice(0, MAX_TOOL_LENGTH),
          pinned: str(a['mcp.tool.pinned_hash']),
          observed: str(a['mcp.tool.observed_hash']),
          category: str(a['mcp.tool.integrity.error_category'])?.slice(0, 32),
          pinAgeMs: num(a['mcp.tool.pin_age_ms']),
          atMs: num(event.timeMs) ?? span.startTimeMs,
        });
      } else if (event.name === EVENT_DESCRIPTION_FLAGGED) {
        const row = contentRow((str(a[TOOL]) ?? 'unknown').slice(0, MAX_TOOL_LENGTH));
        row.descriptionFlags++;
        const types = a['mcp.tool.content.types'];
        for (const t of Array.isArray(types) ? types : []) if (typeof t === 'string') row.types.add(CONTENT_TYPE.test(t) ? t : 'other');
      } else if (event.name === EVENT_UNKNOWN_NAME) {
        continue;
      } else if (event.name === EVENT_AUDIT) {
        const tool = (str(a[TOOL]) ?? toolOf(span)).slice(0, MAX_TOOL_LENGTH);
        const row = sensitive.get(tool) ?? { tool, success: 0, silentFailure: 0, error: 0 };
        const caller = str(a['mcp.caller.id_hash']);
        if (caller) {
          const key = `${tool}\u0000${caller.slice(0, 12)}`;
          const crow = callers.get(key) ?? { tool, caller: caller.slice(0, 12), calls: 0 };
          crow.calls++;
          callers.set(key, crow);
        }
        const outcome = str(a['mcp.tool.outcome']);
        if (outcome === 'success') row.success++;
        else if (outcome === 'silent_failure') row.silentFailure++;
        else if (outcome === 'error') row.error++;
        else continue;
        sensitive.set(tool, row);
      }
    }

    if (!isToolCallSpan(span)) continue;
    const tool = toolOf(span);

    if (attrs[ATTR_SECRET_LEAK_DETECTED] === true) {
      const row = leaks.get(tool) ?? { calls: 0, types: new Set<string>() };
      row.calls++;
      const types = attrs[ATTR_SECRET_LEAK_TYPES];
      for (const t of Array.isArray(types) ? types : []) {
        if (typeof t === 'string') row.types.add(SECRET_TYPE.test(t) ? t : 'other');
      }
      leaks.set(tool, row);
    }

    const pinStatus = attrs[ATTR_PIN_STATUS];
    if (typeof pinStatus === 'string' && (PIN_STATUSES as readonly string[]).includes(pinStatus)) {
      const row = pins.get(tool) ?? { tool, counts: { match: 0, mismatch: 0, unpinned: 0, unknown_tool: 0 } };
      row.counts[pinStatus as PinStatus]++;
      pins.set(tool, row);
    }
    const hash = str(attrs[ATTR_DEFINITION_HASH]);
    const instance = str(attrs[ATTR_INSTANCE_ID]);
    if (hash && instance) {
      const byInstance = latest.get(tool) ?? new Map<string, { hash: string; at: number }>();
      const prev = byInstance.get(instance.slice(0, MAX_ID_LENGTH));
      if (!prev || span.startTimeMs >= prev.at) byInstance.set(instance.slice(0, MAX_ID_LENGTH), { hash, at: span.startTimeMs });
      latest.set(tool, byInstance);
    }
    const contentTypes = attrs[ATTR_CONTENT_TYPES];
    if (Array.isArray(contentTypes)) {
      const row = contentRow(tool);
      row.results++;
      row.matches += num(attrs[ATTR_CONTENT_COUNT]) ?? 0;
      for (const t of contentTypes) if (typeof t === 'string') row.types.add(CONTENT_TYPE.test(t) ? t : 'other');
    }

    if (span.failureCategory === 'auth' && span.status === 'ERROR') {
      const list = authTimes.get(tool) ?? [];
      list.push(span.startTimeMs);
      authTimes.set(tool, list);
    }

    const skewMs = num(attrs[ATTR_CLOCK_SKEW_MS]);
    if (skewMs !== undefined && skewMs > 0) {
      const row = skew.get(tool) ?? { tool, calls: 0, maxMs: 0 };
      row.calls++;
      row.maxMs = Math.max(row.maxMs, skewMs);
      skew.set(tool, row);
    }
  }

  integrity.sort((a, b) => b.atMs - a.atMs);
  const auth: AuthRow[] = [...authTimes.entries()]
    .map(([tool, times]) => ({ tool, failures: times.length, burst: hasBurst([...times].sort((a, b) => a - b)) }))
    .sort((a, b) => Number(b.burst) - Number(a.burst) || b.failures - a.failures || a.tool.localeCompare(b.tool));
  const leakRows: LeakRow[] = [...leaks.entries()]
    .map(([tool, v]) => ({ tool, calls: v.calls, types: [...v.types].sort() }))
    .sort((a, b) => b.calls - a.calls || a.tool.localeCompare(b.tool));
  const sensitiveRows = [...sensitive.values()].sort(
    (a, b) => b.success + b.silentFailure + b.error - (a.success + a.silentFailure + a.error) || a.tool.localeCompare(b.tool),
  );
  const skewRows = [...skew.values()].sort((a, b) => b.maxMs - a.maxMs || a.tool.localeCompare(b.tool));

  rugPulls.sort((a, b) => b.atMs - a.atMs);
  const pinRows = [...pins.values()].sort((a, b) => b.counts.mismatch - a.counts.mismatch || a.tool.localeCompare(b.tool));
  const callerRows = [...callers.values()].sort((a, b) => b.calls - a.calls || a.tool.localeCompare(b.tool) || a.caller.localeCompare(b.caller));
  const contentRows: ContentRow[] = [...content.entries()]
    .map(([tool, v]) => ({ tool, results: v.results, matches: v.matches, types: [...v.types].sort(), descriptionFlags: v.descriptionFlags }))
    .sort((a, b) => b.results + b.descriptionFlags - (a.results + a.descriptionFlags) || a.tool.localeCompare(b.tool));
  const replicaRows: ReplicaRow[] = [...latest.entries()]
    .map(([tool, byInstance]) => {
      const groups = new Map<string, string[]>();
      for (const [id, v] of byInstance) groups.set(v.hash, [...(groups.get(v.hash) ?? []), id]);
      const list = [...groups.entries()]
        .map(([hash, instances]) => ({ hash, instances: instances.sort() }))
        .sort((a, b) => b.instances.length - a.instances.length || a.hash.localeCompare(b.hash));
      return { tool, groups: list, disagree: list.length > 1 };
    })
    .sort((a, b) => Number(b.disagree) - Number(a.disagree) || a.tool.localeCompare(b.tool));

  return {
    pins: pinRows,
    rugPulls,
    callers: callerRows,
    content: contentRows,
    replicas: replicaRows,
    integrity,
    leaks: leakRows,
    auth,
    sensitive: sensitiveRows,
    skew: skewRows,
    any:
      integrity.length + leakRows.length + auth.length + sensitiveRows.length + skewRows.length + pinRows.length + rugPulls.length + callerRows.length + contentRows.length + replicaRows.length > 0,
  };
}
