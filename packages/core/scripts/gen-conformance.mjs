/**
 * Regenerates the language-neutral conformance fixtures in <repo>/conformance
 * (ADR 028, Decision 6) by running the CURRENT, unmodified core functions.
 *
 *   node packages/core/scripts/gen-conformance.mjs          # write the files
 *   node packages/core/scripts/gen-conformance.mjs --check  # fail if they differ
 *
 * Only the curated INPUTS live here; every `expect` value is whatever core
 * produces today. The JS test (test/conformance.test.js) then asserts core
 * still matches the committed files, and the Python suite asserts the
 * Python port matches the same files.
 */
import * as toolNameMod from '../src/tool-name.js';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { trace, context, SpanStatusCode } from '@opentelemetry/api';
import { NodeTracerProvider } from '../test/helpers/tracer-provider.js';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace';
import { MeterProvider, MetricReader } from '@opentelemetry/sdk-metrics';
import { metrics } from '@opentelemetry/api';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';

import { instrumentMcpServer } from '../src/instrument.js';
import * as attrs from '../src/attributes.js';
import * as fpAttrs from '../src/fingerprint/attributes.js';
import { SECRET_STEPS, scrubSecrets, SECRET_PLACEHOLDER } from '../src/fingerprint/normalize/secrets.js';
import { NORMALIZE_STEPS } from '../src/fingerprint/normalize/patterns.js';
import { normalizeMessage, MAX_INPUT_LENGTH } from '../src/fingerprint/normalize/message.js';
import { computeFingerprint, MAX_ERROR_CLASS_LENGTH } from '../src/fingerprint/compose.js';
import { classifyFailureChannel } from '../src/fingerprint/classify/channel.js';
import { setupMeter } from '../src/metrics.js';
import * as stalenessMod from '../src/staleness.js';
import * as integrityAttrs from '../src/tool-integrity/attributes.js';
import { createToolIntegrityEmitter } from '../src/tool-integrity/emitter.js';
import * as integrityCfg from '../src/tool-integrity/config.js';
import { TOOL_HASH_PREFIX, HASHED_DEFINITION_FIELDS } from '../src/tool-integrity/hash.js';
import { MAX_SUBJECT_LENGTH, MAX_TOKEN_LENGTH } from '../src/caller-identity.js';
import { CONTENT_TYPES, MAX_SCANNED_DEFINITIONS, CONTENT_PATTERNS } from '../src/content-detection.js';
import { SECRET_TYPES, MAX_DETECTED_MATCHES } from '../src/fingerprint/normalize/secrets.js';
import { DEFAULT_MAX_SCAN_BYTES, CHUNK_SIZE, CHUNK_OVERLAP, MAX_CONTENT_ITEMS } from '../src/secret-leak.js';
import { MAX_SENSITIVE_PATTERNS, MAX_SENSITIVE_PATTERN_LENGTH, MAX_MATCHED_NAME_LENGTH } from '../src/sensitive-tools.js';
import {
  buildToolHashCases,
  buildSecretTypeCases,
  buildSecretScanCases,
  buildAuthCases,
  buildSensitiveToolCases,
  buildIntegrityTrackerCases,
  buildCallTimeCases,
  buildFailureKindCases,
  buildToolNameCases,
  buildAuthCountCases,
  buildCallerHashCases,
  buildContentTypeCases,
  buildContentScanCases,
  buildDescriptionScanCases,
} from './gen-conformance-security.mjs';
import { MAX_FULL_EXCEPTION_MESSAGE_LENGTH, MAX_FULL_EXCEPTION_STACK_LENGTH } from '../src/instrument.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const CORE_ROOT = path.resolve(here, '..');
export const CONFORMANCE_DIR = path.resolve(CORE_ROOT, '..', '..', 'conformance');
const CORE_VERSION = JSON.parse(readFileSync(path.join(CORE_ROOT, 'package.json'), 'utf8')).version;

/**
 * The conformance contract's OWN version (ADR 034 amendment). An integer, bumped by hand ONLY when the contract
 * changes (names, label keys, caps, fixtures' semantics). Core patch releases that do not touch the contract leave it
 * alone, so they never force edits in packages/python. `coreVersion` in contract.json is informational.
 *
 *   1  core 0.18.1: the original contract (v0.18 security signals listed under `jsOnly`)
 *   2  the four v0.18 security signals (ADRs 029-032) move into the shared contract; only clock skew stays `jsOnly`
 *   3  v0.19 (ADRs 035-037): call-time integrity, pin metadata, caller hash, content detection
 */
export const CONTRACT_VERSION = 3;

const CWD = '/fixed/cwd';

// ---------------------------------------------------------------------------
// patterns.json
// ---------------------------------------------------------------------------

function step(s) {
  return { source: s.pattern.source, flags: s.pattern.flags, replacement: s.replacement, ...(s.type ? { type: s.type } : {}) };
}

/** Regex literals / Set literals that core keeps module-private are read out of the source text. */
const CLASSIFY_FILES = ['validation', 'timeout', 'network', 'auth', 'dependency', 'serialization'];

export function extractPrivateRegexes() {
  const out = {};
  const files = CLASSIFY_FILES.map((n) => ['classify/' + n + '.js', path.join(CORE_ROOT, 'src/fingerprint/classify', n + '.js')]);
  files.push(['classify/channel.js', path.join(CORE_ROOT, 'src/fingerprint/classify/channel.js')]);
  for (const [label, file] of files) {
    const text = readFileSync(file, 'utf8');
    // /literal/flags on the right-hand side of a top-level `const X_RE =`
    const re = /^const (\w+_RE) =\s*\n?\s*\/((?:\\.|\[(?:\\.|[^\]\\])*\]|[^/\\\n[])+)\/([a-z]*);/gm;
    let m;
    while ((m = re.exec(text))) {
      const rx = new RegExp(m[2], m[3]);
      out[`${label}#${m[1]}`] = { source: rx.source, flags: rx.flags };
    }
  }
  return out;
}

export function extractClassifierTables() {
  const out = {};
  for (const n of CLASSIFY_FILES) {
    const file = path.join(CORE_ROOT, 'src/fingerprint/classify', n + '.js');
    const text = readFileSync(file, 'utf8');
    const re = /^const (KNOWN_\w+) = new Set\((\[[\s\S]*?\])\);/gm;
    let m;
    while ((m = re.exec(text))) {
      out[`${n}#${m[1]}`] = Function(`"use strict"; return (${m[2]});`)();
    }
    const pre = /^const (KNOWN_PREFIXES) = (\[[\s\S]*?\]);/gm;
    while ((m = pre.exec(text))) {
      out[`${n}#${m[1]}`] = Function(`"use strict"; return (${m[2]});`)();
    }
  }
  return out;
}

export function buildPatterns() {
  return {
    schema: 1,
    note: 'Generated by packages/core/scripts/gen-conformance.mjs from the live core objects. Do not edit by hand.',
    secretPlaceholder: SECRET_PLACEHOLDER,
    secretSteps: SECRET_STEPS.map(step),
    toolNamePatterns: { prelisting: toolNameMod.PRELISTING_NAME_PATTERN, strip: toolNameMod.STRIP_PATTERN },
    contentPatterns: CONTENT_PATTERNS.map(([type, source, flags]) => ({ type, source, flags })),
    normalizeSteps: NORMALIZE_STEPS.map(step),
    privateRegexes: extractPrivateRegexes(),
    classifierTables: extractClassifierTables(),
  };
}

// ---------------------------------------------------------------------------
// contract.json
// ---------------------------------------------------------------------------

class TestMetricReader extends MetricReader {
  onForceFlush() {
    return Promise.resolve();
  }
  onShutdown() {
    return Promise.resolve();
  }
}

/** The four original metrics, then the three v0.18 security counters (contract version 2). */
const CORE_METRIC_NAMES = [
  'mcp.tool.calls',
  'mcp.tool.errors',
  'mcp.tool.silent_failures',
  'mcp.tool.duration',
  'mcp.tool.auth_failures',
  'mcp.tool.secret_leaks',
  'mcp.tool.integrity_violations',
];

export async function buildContract() {
  const reader = new TestMetricReader();
  const provider = new MeterProvider({ readers: [reader] });
  metrics.setGlobalMeterProvider(provider);
  let found;
  try {
    const rec = setupMeter('0.0.0');
    // every label variant: with and without the optional category
    rec.recordCall('t');
    rec.recordError('t', 'Error', 'internal');
    rec.recordError('t', 'Error');
    rec.recordSilentFailure('t', 'internal');
    rec.recordSilentFailure('t');
    rec.recordDuration('t', 1, 'silent_failure', 'internal');
    rec.recordDuration('t', 1, 'success');
    // v0.18.0 JS-only counters (ADR 034): register them through the same code paths core uses.
    rec.recordAuthFailure('t');
    rec.recordSecretLeak('t');
    createToolIntegrityEmitter('0.0.0', true).emit({ findings: [], violationTools: ['t'], firstSnapshot: null });
    const { resourceMetrics } = await reader.collect();
    found = resourceMetrics.scopeMetrics;
  } finally {
    await provider.shutdown();
    metrics.disable();
  }
  const scopeNames = new Set(found.map((s) => s.scope.name));
  if (scopeNames.size !== 1) throw new Error('expected one meter scope, got ' + [...scopeNames]);
  const [scopeName] = scopeNames;

  const all = found.flatMap((s) => s.metrics);
  const metricList = CORE_METRIC_NAMES.map((name) => {
    const m = all.find((x) => x.descriptor.name === name);
    if (!m) throw new Error('metric not registered: ' + name);
    return metricSpec(name, m);
  });

  function metricSpec(name, m) {
    const keySets = m.dataPoints.map((dp) => Object.keys(dp.attributes).sort());
    const required = keySets.reduce((acc, ks) => acc.filter((k) => ks.includes(k)));
    const union = [...new Set(keySets.flat())].sort();
    return {
      name,
      kind: String(m.descriptor.type).toLowerCase(),
      unit: m.descriptor.unit ?? '',
      description: m.descriptor.description,
      labelKeys: required,
      optionalLabelKeys: union.filter((k) => !required.includes(k)),
    };
  }

  return {
    schema: 1,
    note: 'Generated by packages/core/scripts/gen-conformance.mjs from the live core exports. Do not edit by hand.',
    contractVersion: CONTRACT_VERSION,
    coreVersion: CORE_VERSION,
    instrumentationScope: scopeName,
    span: {
      name: { method: attrs.MCP_METHOD_NAME_TOOLS_CALL, template: 'tools/call <tool>', kind: 'SERVER' },
      attributes: {
        methodName: attrs.ATTR_MCP_METHOD_NAME,
        genAiOperationName: attrs.ATTR_GEN_AI_OPERATION_NAME,
        genAiToolName: attrs.ATTR_GEN_AI_TOOL_NAME,
        toolArgumentCount: attrs.ATTR_MCP_TOOL_ARGUMENT_COUNT,
        jsonrpcRequestId: attrs.ATTR_JSONRPC_REQUEST_ID,
        errorType: attrs.ATTR_ERROR_TYPE,
      },
      fingerprintAttributes: { ...fpAttrs.ATTRIBUTE_KEYS },
      values: {
        methodName: attrs.MCP_METHOD_NAME_TOOLS_CALL,
        operationName: attrs.GEN_AI_OPERATION_NAME_EXECUTE_TOOL,
        toolErrorType: attrs.ERROR_TYPE_TOOL_ERROR,
        outcomes: {
          success: attrs.MCP_TOOL_OUTCOME_SUCCESS,
          error: attrs.MCP_TOOL_OUTCOME_ERROR,
          silentFailure: attrs.MCP_TOOL_OUTCOME_SILENT_FAILURE,
        },
        isErrorOrigin: 'tool_error',
        thrownOrigin: 'thrown',
        isErrorClass: 'MCPToolError',
      },
      /** attribute keys core sets on the tools/call span that the Python port defers (ADR 028 Decision 2) */
      deferredInPython: [fpAttrs.ATTRIBUTE_KEYS.VALIDATION_PATHS],
    },
    metrics: metricList,
    /**
     * The v0.18 security signals (ADRs 029-032), shared by both ports since contract version 2. Option names are
     * the JS spellings; Python spells them in snake_case (`sensitive_tools`, `secret_leak_detection`,
     * `tool_integrity`, and `max_scan_bytes` inside).
     */
    security: {
      spanAttributes: [
        attrs.ATTR_MCP_TOOL_SENSITIVE,
        attrs.ATTR_MCP_TOOL_SECRET_LEAK_DETECTED,
        attrs.ATTR_MCP_TOOL_SECRET_LEAK_TYPES,
        attrs.ATTR_MCP_TOOL_SECRET_LEAK_COUNT,
        attrs.ATTR_MCP_TOOL_SECRET_LEAK_SCAN_TRUNCATED,
        integrityAttrs.ATTR_TOOL_DEFINITION_HASH,
        integrityAttrs.ATTR_TOOL_PIN_STATUS,
        attrs.ATTR_MCP_TOOL_CONTENT_DETECTED,
        attrs.ATTR_MCP_TOOL_CONTENT_TYPES,
        attrs.ATTR_MCP_TOOL_CONTENT_COUNT,
        attrs.ATTR_MCP_TOOL_CONTENT_SCAN_TRUNCATED,
        integrityAttrs.ATTR_MCP_TOOL_NAME_HASH,
      ],
      spanEvents: [
        {
          name: attrs.SPAN_EVENT_NAME_AUDIT_SENSITIVE_CALL,
          attributes: [attrs.ATTR_GEN_AI_TOOL_NAME, attrs.ATTR_MCP_TOOL_OUTCOME, attrs.ATTR_MCP_TOOL_DURATION_MS, fpAttrs.ATTRIBUTE_KEYS.CATEGORY, attrs.ATTR_MCP_CALLER_ID_HASH],
        },
        {
          name: integrityAttrs.SPAN_EVENT_INTEGRITY_CHANGED,
          attributes: [attrs.ATTR_GEN_AI_TOOL_NAME, integrityAttrs.ATTR_INTEGRITY_OLD_HASH, integrityAttrs.ATTR_INTEGRITY_NEW_HASH],
        },
        {
          name: integrityAttrs.SPAN_EVENT_INTEGRITY_PIN_MISMATCH,
          attributes: [
            attrs.ATTR_GEN_AI_TOOL_NAME,
            integrityAttrs.ATTR_INTEGRITY_EXPECTED_HASH,
            integrityAttrs.ATTR_INTEGRITY_ACTUAL_HASH,
            integrityAttrs.ATTR_INTEGRITY_SEVERITY,
            integrityAttrs.ATTR_TOOL_PIN_AGE_MS,
          ],
        },
        { name: integrityAttrs.SPAN_EVENT_INTEGRITY_ADDED, attributes: [attrs.ATTR_GEN_AI_TOOL_NAME, integrityAttrs.ATTR_INTEGRITY_NEW_HASH] },
        { name: integrityAttrs.SPAN_EVENT_INTEGRITY_REMOVED, attributes: [attrs.ATTR_GEN_AI_TOOL_NAME, integrityAttrs.ATTR_INTEGRITY_OLD_HASH] },
        { name: integrityAttrs.SPAN_EVENT_INTEGRITY_UNKNOWN_NAME, attributes: [attrs.ATTR_GEN_AI_TOOL_NAME, integrityAttrs.ATTR_MCP_TOOL_NAME_HASH] },
        {
          name: integrityAttrs.SPAN_EVENT_INTEGRITY_SUSPECTED_RUG_PULL,
          attributes: [
            attrs.ATTR_GEN_AI_TOOL_NAME,
            integrityAttrs.ATTR_TOOL_PINNED_HASH,
            integrityAttrs.ATTR_TOOL_OBSERVED_HASH,
            integrityAttrs.ATTR_INTEGRITY_ERROR_CATEGORY,
            integrityAttrs.ATTR_INTEGRITY_SEVERITY,
            integrityAttrs.ATTR_TOOL_PIN_AGE_MS,
          ],
        },
        {
          name: integrityAttrs.SPAN_EVENT_TOOL_CALL_ERROR,
          attributes: [attrs.ATTR_GEN_AI_TOOL_NAME, integrityAttrs.ATTR_TOOL_PINNED_HASH, integrityAttrs.ATTR_TOOL_OBSERVED_HASH],
        },
        {
          name: attrs.SPAN_EVENT_DESCRIPTION_FLAGGED,
          attributes: [attrs.ATTR_GEN_AI_TOOL_NAME, attrs.ATTR_MCP_TOOL_CONTENT_TYPES, attrs.ATTR_MCP_TOOL_CONTENT_COUNT],
        },
      ],
      options: ['sensitiveTools', 'secretLeakDetection', 'toolIntegrity', 'callerIdentity', 'contentDetection'],
      authFailureCategory: 'auth',
      secretTypes: [...SECRET_TYPES],
      secretLeak: {
        defaultMaxScanBytes: DEFAULT_MAX_SCAN_BYTES,
        budgetUnit: 'utf16-code-units',
        chunkSize: CHUNK_SIZE,
        chunkOverlap: CHUNK_OVERLAP,
        maxContentItems: MAX_CONTENT_ITEMS,
        maxDetectedMatches: MAX_DETECTED_MATCHES,
      },
      sensitiveTools: {
        maxPatterns: MAX_SENSITIVE_PATTERNS,
        maxPatternLength: MAX_SENSITIVE_PATTERN_LENGTH,
        maxMatchedNameLength: MAX_MATCHED_NAME_LENGTH,
      },
      integrity: {
        hashPrefix: TOOL_HASH_PREFIX,
        hashPattern: '^sha256:[0-9a-f]{64}$',
        hashedFields: [...HASHED_DEFINITION_FIELDS],
        severityHigh: integrityAttrs.INTEGRITY_SEVERITY_HIGH,
        maxPins: integrityCfg.MAX_PINS,
        maxTrackedTools: integrityCfg.MAX_TRACKED_TOOLS,
        pinStatuses: [
          integrityAttrs.PIN_STATUS_MATCH,
          integrityAttrs.PIN_STATUS_MISMATCH,
          integrityAttrs.PIN_STATUS_UNPINNED,
          integrityAttrs.PIN_STATUS_UNKNOWN_TOOL,
        ],
        identityAttributes: [integrityAttrs.ATTR_SERVICE_VERSION, integrityAttrs.ATTR_SERVICE_INSTANCE_ID],
        rugPullFailureKinds: ['validation', 'unknown_name'],
        pinsFileVersion: integrityCfg.PINS_FILE_VERSION,
        maxPinNoteLength: integrityCfg.MAX_PIN_NOTE_LENGTH,
      },
      callerIdentity: {
        attribute: attrs.ATTR_MCP_CALLER_ID_HASH,
        hash: 'sha256(utf8(salt + ":" + subject)) as lowercase hex',
        maxSubjectLength: MAX_SUBJECT_LENGTH,
        maxTokenLength: MAX_TOKEN_LENGTH,
      },
      toolName: {
        unknownPlaceholder: toolNameMod.UNKNOWN_TOOL_NAME,
        maxAttributeLength: toolNameMod.MAX_TOOL_NAME_ATTR_LENGTH,
        hashLength: toolNameMod.TOOL_NAME_HASH_LENGTH,
        maxKnownNames: toolNameMod.MAX_KNOWN_TOOL_NAMES,
        maxPrelistingNames: toolNameMod.MAX_PRELISTING_NAMES,
      },
      contentDetection: {
        types: [...CONTENT_TYPES],
        maxScannedDefinitions: MAX_SCANNED_DEFINITIONS,
      },
    },
    /** Core-only signals: the Python port does not implement them (no staleness detection yet). */
    jsOnly: {
      since: 'core 0.18.0',
      spanAttributes: [stalenessMod.ATTR_MCP_TOOL_FRESHNESS_CLOCK_SKEW_MS],
      options: ['staleness.clockSkewToleranceMs'],
    },
    allowlists: {
      metricSafeAttributes: [...attrs.METRIC_SAFE_ATTRIBUTES],
      fingerprintMetricSafeAttributes: [...fpAttrs.METRIC_SAFE_ATTRIBUTES],
    },
    failure: {
      categories: ['validation', 'timeout', 'network', 'auth', 'dependency', 'serialization', 'internal', 'unknown'],
      channels: ['execution', 'protocol.not_found', 'protocol.input', 'protocol.output', 'protocol.other', 'unknown'],
      hashVersion: 'v1',
      fallbackFingerprint: '0000000000000000',
      fallbackSignature: 'unfingerprintable',
    },
    errorRecording: {
      modes: ['full', 'normalized', 'none'],
      defaultMode: 'full',
      envVar: 'OTEL_MCP_ERROR_RECORDING_MODE',
      maxErrorClassLength: MAX_ERROR_CLASS_LENGTH,
      maxNormalizeInputLength: MAX_INPUT_LENGTH,
      maxFullMessageLength: MAX_FULL_EXCEPTION_MESSAGE_LENGTH,
      maxFullStackLength: MAX_FULL_EXCEPTION_STACK_LENGTH,
      truncationMarker: ' …[truncated by opentel-mcp]',
    },
  };
}

// ---------------------------------------------------------------------------
// cases
// ---------------------------------------------------------------------------

const WS_EXOTIC = '\u00a0\u1680\u2000\u2001\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff';

/** [id, raw message] pairs fed to normalize.json AND tool-error.json (as an isError result's first text). */
function messageInputs() {
  const m = [];
  const add = (id, raw) => m.push([id, raw]);

  // --- the 19 Finding-5 style adversarial probes ---------------------------
  add('probe-unicode-word-before-digits', 'café1700000000');
  add('probe-arabic-indic-digits', 'order ٣٤٥٦٧ failed');
  add('probe-ascii-digits-next-to-arabic', 'code 12345٣ end');
  add('probe-line-separator-network-error', 'network\u2028error');
  add('probe-paragraph-separator-network-error', 'network\u2029error');
  add('probe-lf-network-error', 'network\nerror');
  add('probe-cr-network-error', 'network\rerror');
  add('probe-same-line-network-error', 'network failure error');
  add('probe-leading-fs-control', '\x1cinvalid thing 12345');
  add('probe-trailing-bom', 'something broke 12345\ufeff');
  add('probe-leading-bom', '\ufeffsomething broke 12345');
  add('probe-nel-not-js-whitespace', '\u0085retry later 99999');
  add('probe-fs-gs-rs-us-controls', '\x1c\x1d\x1e\x1f bad 123456');
  add('probe-u180e-not-whitespace', '\u180e\u180e timeout? 4444');
  add('probe-exotic-whitespace-collapse', `a${WS_EXOTIC}b${WS_EXOTIC}c`);
  add('probe-exotic-whitespace-trim', `${WS_EXOTIC}padded 12345${WS_EXOTIC}`);
  add('probe-kelvin-sign-secret-key', 'api_\u212aey=abc123def456');
  add('probe-kelvin-sign-in-word', 'user \u212aey token=abc1234567');
  add('probe-long-s-secret-key', 'ſecret=abcdefgh1234');
  add('probe-dotless-i-bearer', 'Bearer abcdefghijklmnopqrstuvwxyz0123456789');
  add('probe-surrogate-pair-split-at-cap', 'x'.repeat(2047) + '😀 tail 123456');
  add('probe-surrogate-pair-before-cap', 'x'.repeat(2046) + '😀 tail 123456');
  add('probe-emoji-counts-two-units-in-class', 'token: 1😀😀');
  add('probe-emoji-counts-two-units-in-class-short', 'token: 1😀');
  add('probe-emoji-run-in-url', 'see https://example.com/😀😀 now');
  add('probe-lone-high-surrogate', 'bad \ud800 data 12345');
  add('probe-lone-low-surrogate', 'bad \udc00 data 12345');
  add('probe-lone-surrogate-at-cap', 'y'.repeat(2047) + '\ud83d tail');
  add('probe-fullwidth-digits', 'id １２３４５６７８９０ bad');
  add('probe-non-ascii-letters-around-hex', 'éabcdef12345678é');
  add('probe-turkish-dotted-i-timeout', 'TİMEOUT happened');

  // --- number / id / address shapes ---------------------------------------
  add('uuid-lower', 'user 123e4567-e89b-12d3-a456-426614174000 not found');
  add('uuid-upper', 'user 123E4567-E89B-12D3-A456-426614174000 not found');
  add('email', 'send to bob.smith+tag@example.co.uk failed');
  add('url-with-query', 'GET https://api.example.com:8443/v1/items?id=42&x=y returned 500');
  add('url-custom-scheme', 'failed to open postgres://db.internal/foo');
  add('ipv4', 'connect to 192.168.1.20 refused');
  add('ipv4-not-quite', 'version 999.999.999.999 unknown');
  add('ipv6-full', 'peer 2001:0db8:85a3:0000:0000:8a2e:0370:7334 reset');
  add('ipv6-compressed', 'peer fe80::1ff:fe23:4567:890a reset');
  add('ipv6-loopback', 'bind ::1 failed');
  add('iso-timestamp', 'at 2026-10-25T12:34:56.789Z the job died');
  add('iso-timestamp-offset', 'at 2026-10-25T12:34:56+05:30 the job died');
  add('epoch-seconds', 'token issued 1700000000 expired');
  add('epoch-millis', 'token issued 1700000000123 expired');
  add('epoch-eleven-digits', 'value 17000000001 odd');
  add('posix-path', 'ENOENT: no such file /var/lib/app/data/file-1.json');
  add('windows-path-backslash', 'cannot read C:\\Users\\bob\\data.json now');
  add('windows-path-forward', 'cannot read D:/work/repo/x.txt now');
  add('hex-run', 'object deadbeefcafe1234 missing');
  add('hex-seven-chars-stays', 'object deadbee missing');
  add('port-in-range', 'listen on host:8080 failed');
  add('port-below-range', 'listen on host:1023 failed');
  add('port-above-range', 'listen on host:65536 failed');
  add('port-max', 'listen on host:65535 failed');
  add('num-three-digits', 'row 123 bad');
  add('num-two-digits', 'row 12 bad');
  add('quoted-mixed-id-single', "no such record 'abc12345'");
  add('quoted-mixed-id-double', 'no such record "Abc123Def456"');
  add('quoted-alpha-only-stays', 'no such record "abcdefghij"');
  add('quoted-digits-only-stays', 'no such record "1234567890"');
  add('quoted-id-too-long', 'no such record "' + 'a1'.repeat(33) + '"');
  add('quoted-id-mismatched-quotes', `no such record "abc12345'`);
  add('whitespace-runs', 'a  b\t\tc\n\nd   e');
  add('empty', '');
  add('only-whitespace', '   \t\n ');
  add('plain', 'something went wrong');
  add('long-2048-boundary', 'z'.repeat(2048) + ' ignored 12345');
  add('long-5000', 'ab '.repeat(2000));
  add('digit-run-straddles-cap', 'q'.repeat(2045) + '1234567 tail');

  // --- classifier wording -------------------------------------------------
  add('cls-validation-invalid', 'Invalid argument supplied');
  add('cls-validation-must-be', 'value MUST BE positive');
  add('cls-validation-required', 'field is Required');
  add('cls-timeout-timed-out', 'request TIMED OUT after 30s');
  add('cls-timeout-timeout', 'operation Timeout');
  add('cls-timeout-beats-network', 'network timeout error');
  add('cls-network-fetch-failed', 'fetch failed');
  add('cls-network-network-error', 'a Network problem caused an Error');
  add('cls-network-reversed-not-matching', 'error then network');
  add('cls-auth-unauthorized', 'Unauthorized request');
  add('cls-auth-forbidden', 'FORBIDDEN');
  add('cls-auth-authenticat', 'could not authenticate user');
  add('cls-auth-not-authorized', 'user is not authorized to perform x');
  add('cls-auth-permission-denied', 'Permission denied (publickey)');
  add('cls-auth-permissions-denied', 'permissions denied here');
  add('cls-auth-access-denied', 'Access Denied');
  add('cls-auth-insufficient', 'Insufficient permissions for op');
  add('cls-auth-bare-authorized-no-match', 'user is authorized to proceed');
  add('cls-serialization-unexpected-token', 'Unexpected token < in input');
  add('cls-serialization-json', 'bad JSON here');
  add('cls-serialization-json-word-boundary', 'JSONLines are fine');
  add('cls-internal', 'something exploded');
  add('cls-validation-beats-timeout', 'invalid timeout value');
  add('cls-validation-beats-auth', 'invalid credentials: forbidden');

  // --- secrets ------------------------------------------------------------
  add('sec-url-userinfo', 'connect postgres://admin:hunter2pass@db.internal:5432/app failed');
  add('sec-url-userinfo-no-password-stays', 'connect https://bob@example.com/x failed');
  add('sec-jwt', 'bad token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c here');
  add('sec-bearer', 'Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345== rejected');
  add('sec-bearer-short-stays', 'Bearer token missing');
  add('sec-basic', 'Authorization: basic dXNlcjpwYXNzd29yZHVzZXI6cGFzc3dvcmQ= rejected');
  add('sec-aws-key', 'key AKIAIOSFODNN7EXAMPLE rejected');
  add('sec-aws-key-lowercase-stays', 'key akiaiosfodnn7example rejected');
  add('sec-openai', 'invalid key sk-abcdefghijklmnopqrstuvwxyz1234 provided');
  add('sec-anthropic', 'invalid key sk-ant-api03-abcdefghijklmnopqrstuvwxyz provided');
  add('sec-stripe', 'invalid key sk_live_abcdefghijklmnop1234 provided');
  add('sec-github', 'invalid key ghp_abcdefghijklmnopqrstuvwxyz0123456789 provided');
  add('sec-github-pat', 'invalid key github_pat_abcdefghijklmnopqrstuvwxyz provided');
  add('sec-slack', 'invalid key xoxb-1234567890-abcdefghij provided');
  add('sec-google', 'invalid key AIzaSyA-abcdefghijklmnopqrstuvwxyz012345 provided');
  add('sec-query-token', 'GET /x?token=abc123&y=2 failed');
  add('sec-query-api-key', 'GET /x?api_key=abc123&y=2 failed');
  add('sec-assign-password', 'login failed password=hunter2');
  add('sec-assign-password-quoted', "login failed password='hunter2'");
  add('sec-json-client-secret', 'body {"client_secret": "s3cr3t-value"} rejected');
  add('sec-colon-with-digit', 'token: abc123 rejected');
  add('sec-colon-no-digit-stays', 'token: expired');
  add('sec-colon-short-stays', 'token: a1');
  add('sec-tokenizer-stays', 'tokenizer=bert');
  add('sec-secretary-stays', 'secretary: bob1234');
  add('sec-case-insensitive', 'PASSWORD=Hunter2 API-KEY=abc');
  add('sec-multiple', 'a=1 token=aaa password=bbb sk-abcdefghijklmnopqrstuvwxyz1234');
  add('sec-before-hex-normalize', 'token=deadbeefcafe1234deadbeef');
  return m;
}

function resultFor(text) {
  return { content: [{ type: 'text', text }], isError: true };
}

function buildNormalizeCases() {
  return messageInputs().map(([id, raw]) => ({
    id,
    input: { raw },
    expect: { scrubbed: scrubSecrets(raw), normalizedMessage: normalizeMessage(raw) },
    languages: ['js', 'py'],
  }));
}

function toolErrorExpect(result, toolName, origin = 'tool_error') {
  const ctx = { toolName, origin, cwd: CWD };
  const fp = computeFingerprint(result, ctx);
  return {
    ctx,
    expect: {
      fingerprint: fp.fingerprint,
      signature: fp.signature,
      category: fp.category,
      origin: fp.origin,
      errorClass: fp.inputs.errorClass,
      normalizedMessage: fp.inputs.normalizedMessage,
      stackSignature: fp.inputs.stackSignature,
      channel: classifyFailureChannel(result),
      attributes: {
        ...fpAttrs.toSpanAttributes(fp),
        [fpAttrs.ATTRIBUTE_KEYS.CHANNEL]: classifyFailureChannel(result),
      },
    },
  };
}

const CHANNEL_TEXTS = [
  ['channel-input-validation-v1', 'MCP error -32602: Input validation error: Invalid arguments for tool foo: bad shape'],
  ['channel-output-validation-v1', 'MCP error -32602: Output validation error: Tool foo has an output schema but no structured content was provided'],
  ['channel-not-found-v1', 'MCP error -32602: Tool foo not found'],
  ['channel-disabled-v1', 'MCP error -32602: Tool foo disabled'],
  ['channel-invalid-params-other', 'MCP error -32602: something else'],
  ['channel-method-not-found', 'MCP error -32601: Method not found'],
  ['channel-other-code', 'MCP error -32000: boom'],
  ['channel-positive-code', 'MCP error 5: boom'],
  ['channel-wrapper-no-space', 'MCP error -32602:Input validation error: x'],
  ['channel-wrapper-exotic-ws', 'MCP error -32602:\u00a0\u3000Input validation error: x'],
  ['channel-wrapper-leading-newline', '\nMCP error -32602: Input validation error: x'],
  ['channel-wrapper-multiline-rest', 'MCP error -32602: Input validation error:\nline two'],
  ['channel-wrapper-trailing-newline', 'MCP error -32601: gone\n'],
  ['channel-wrapper-arabic-digits', 'MCP error -٣٢٦٠٢: Input validation error: x'],
  ['channel-v2-input-validation', 'Input validation error: Invalid arguments for tool foo: nope'],
  ['channel-v2-output-validation', 'Output validation error: Tool foo has an output schema'],
  ['channel-v2-not-found-is-execution', 'Tool foo not found'],
  ['channel-execution', 'the database is down'],
  ['channel-empty-text', ''],
  ['channel-wrapper-in-middle', 'oops: MCP error -32602: Input validation error: x'],
  ['channel-marker-in-middle', 'oops: Input validation error: x'],
];

function buildToolErrorCases() {
  const cases = [];
  const tool = 'some-tool';
  for (const [id, raw] of messageInputs()) {
    cases.push({ id: `msg:${id}`, input: { result: resultFor(raw) }, languages: ['js', 'py'], ...toolErrorExpect(resultFor(raw), tool) });
  }
  for (const [id, raw] of CHANNEL_TEXTS) {
    cases.push({ id, input: { result: resultFor(raw) }, languages: ['js', 'py'], ...toolErrorExpect(resultFor(raw), 'foo') });
  }
  // Existing compose.fixtures.test.js seeds (fingerprints pinned to the v0.6.1 tag).
  const seeds = [
    ['seed-v061-invalid-input', 'some-tool', 'invalid input: missing field "email"'],
    ['seed-v061-disguised-output-validation', 'foo', 'MCP error -32602: Output validation error: Tool foo has an output schema but no structured content was provided'],
    // The exact texts the Python end-to-end tests (packages/python/tests/e2e) send through the real dashboard.
    ['e2e-silent-text', 'silent', "invalid input: missing field 'email' 12345"],
    ['e2e-silent-text-fastmcp1', 'silent', "Error executing tool silent: invalid input: missing field 'email' 12345"],
  ];
  for (const [id, t, raw] of seeds) {
    cases.push({ id, input: { result: resultFor(raw) }, languages: ['js', 'py'], ...toolErrorExpect(resultFor(raw), t) });
  }
  // Tool-name variants
  for (const [id, t] of [
    ['tool-empty-string', ''],
    ['tool-unicode', 'ツール-名前'],
    ['tool-with-pipe', 'a|b'],
    ['tool-null', null],
    ['tool-long', 't'.repeat(300)],
  ]) {
    const result = resultFor('invalid thing 12345');
    cases.push({ id, input: { result }, languages: ['js', 'py'], ...toolErrorExpect(result, t) });
  }
  // Result shapes
  const shapes = [
    ['shape-no-content', { isError: true }],
    ['shape-content-not-array', { isError: true, content: 'boom' }],
    ['shape-content-empty', { isError: true, content: [] }],
    ['shape-content-first-null', { isError: true, content: [null] }],
    ['shape-content-first-no-text', { isError: true, content: [{ type: 'image', data: 'AAAA' }] }],
    ['shape-content-text-number', { isError: true, content: [{ type: 'text', text: 42 }] }],
    ['shape-content-text-null', { isError: true, content: [{ type: 'text', text: null }] }],
    ['shape-second-block-ignored', { isError: true, content: [{ type: 'text', text: 'first 12345' }, { type: 'text', text: 'second invalid' }] }],
    ['shape-structured-content-ignored', { isError: true, content: [{ type: 'text', text: 'boom' }], structuredContent: { a: 1 } }],
  ];
  for (const [id, result] of shapes) {
    cases.push({ id, input: { result }, languages: ['js', 'py'], ...toolErrorExpect(result, 'some-tool') });
  }
  return cases;
}

function buildChannelCases() {
  const c = [];
  const add = (id, failure) => c.push({ id, input: { failure }, expect: { channel: classifyFailureChannel(failure) }, languages: ['js', 'py'] });
  for (const [id, raw] of CHANNEL_TEXTS) add(`result:${id}`, resultFor(raw));
  add('error-result-code-ignored', { isError: true, code: -32601, content: [{ type: 'text', text: 'plain' }] });
  add('is-error-false', { isError: false, content: [{ type: 'text', text: 'x' }] });
  add('is-error-string-true', { isError: 'true', content: [] });
  add('rpc-method-not-found', { code: -32601, message: 'MCP error -32601: Method not found' });
  add('rpc-invalid-params-input', { code: -32602, message: 'MCP error -32602: Input validation error: bad' });
  add('rpc-invalid-params-output', { code: -32602, message: 'Output validation error: bad' });
  add('rpc-invalid-params-not-found', { code: -32602, message: 'Tool x not found' });
  add('rpc-invalid-params-disabled', { code: -32602, message: 'Tool x is DISABLED' });
  add('rpc-invalid-params-other', { code: -32602, message: 'whatever' });
  add('rpc-invalid-params-empty', { code: -32602, message: '' });
  add('rpc-invalid-params-no-message', { code: -32602 });
  add('rpc-invalid-params-non-string-message', { code: -32602, message: 7 });
  add('rpc-internal-error', { code: -32603, message: 'boom' });
  add('rpc-float-code', { code: -32602.5, message: 'x' });
  add('rpc-string-code', { code: '-32602', message: 'x' });
  add('rpc-no-code', { message: 'x' });
  add('not-an-object-array', []);
  add('not-an-object-string', 'boom');
  add('not-an-object-null', null);
  add('not-an-object-number', 5);
  add('empty-object', {});
  return c;
}

function buildClassifyCases() {
  // Stack-less thrown-shaped records: language-neutral classification by name/code/status/message.
  const c = [];
  const add = (id, err, toolName = 'tool') => {
    const ctx = { toolName, origin: 'thrown', cwd: CWD };
    const fp = computeFingerprint(err, ctx);
    c.push({
      id,
      input: { error: err },
      ctx,
      expect: {
        fingerprint: fp.fingerprint,
        signature: fp.signature,
        category: fp.category,
        errorClass: fp.inputs.errorClass,
        normalizedMessage: fp.inputs.normalizedMessage,
        stackSignature: fp.inputs.stackSignature,
        channel: classifyFailureChannel(err),
      },
      languages: ['js', 'py'],
    });
  };
  for (const n of ['ZodError', 'ValidationError', 'JoiError', 'YupError']) add(`name-validation-${n}`, { name: n, message: 'x' });
  for (const n of ['TimeoutError', 'AbortError']) add(`name-timeout-${n}`, { name: n, message: 'x' });
  for (const code of ['ETIMEDOUT', 'ESOCKETTIMEDOUT']) add(`code-timeout-${code}`, { name: 'Error', message: 'x', code });
  for (const code of ['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE', 'EAI_AGAIN']) {
    add(`code-network-${code}`, { name: 'Error', message: 'x', code });
  }
  add('name-network-FetchError', { name: 'FetchError', message: 'x' });
  for (const s of [401, 403]) {
    add(`status-auth-${s}`, { name: 'HttpError', message: 'x', status: s });
    add(`statusCode-auth-${s}`, { name: 'HttpError', message: 'x', statusCode: s });
  }
  add('status-not-auth-404', { name: 'HttpError', message: 'x', status: 404 });
  add('status-string-401-not-auth', { name: 'HttpError', message: 'x', status: '401' });
  add('status-wins-over-statusCode', { name: 'HttpError', message: 'x', status: 500, statusCode: 401 });
  for (const n of ['UnauthorizedError', 'ForbiddenError', 'AuthError']) add(`name-auth-${n}`, { name: n, message: 'x' });
  for (const code of ['EACCES', 'EPERM']) add(`code-auth-${code}`, { name: 'Error', message: 'x', code });
  for (const n of ['MongoError', 'PostgresError', 'MySQLError', 'RedisError', 'MongoNetworkError', 'RedisConnectionError', 'ElasticsearchError', 'PostgresWarning', 'MongoThing']) {
    add(`name-dependency-${n}`, { name: n, message: 'x' });
  }
  add('name-syntax-json', { name: 'SyntaxError', message: 'bad JSON at 3' });
  add('name-syntax-no-json', { name: 'SyntaxError', message: 'bad thing' });
  add('name-internal-default', { name: 'TypeError', message: 'x is undefined' });
  add('mcp-error-input-validation', { name: 'McpError', message: 'MCP error -32602: Input validation error: Invalid arguments for tool foo: bad shape', code: -32602 }, 'foo');
  add('mcp-error-not-found', { name: 'McpError', message: 'MCP error -32602: Tool some-tool not found', code: -32602 }, 'some-tool');
  add('mcp-error-method-not-found', { name: 'McpError', message: 'MCP error -32601: Method not found', code: -32601 });
  add('mcp-error-internal', { name: 'McpError', message: 'MCP error -32603: boom', code: -32603 });
  add('name-nonstring-class', { name: 7, message: 'x' });
  add('name-long-class-capped', { name: 'E'.repeat(300), message: 'x' });
  add('name-missing', { message: 'x' });
  add('message-missing', { name: 'Thing' });
  add('code-nonstring-ignored', { name: 'Error', message: 'x', code: 110 });
  add('code-wins-nothing-over-name', { name: 'ZodError', message: 'x', code: 'ETIMEDOUT' });
  add('thrown-string', 'plain string failure 12345');
  return c;
}

/** Runs a throwing handler through the real instrumentMcpServer() and reports the exception event. */
export async function recordedException(mode, spec) {
  const exporter = new InMemorySpanExporter();
  const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
  provider.register({ contextManager: null, propagator: null });
  try {
    const server = new Server({ name: 's', version: '0.0.0' }, { capabilities: { tools: {} } });
    instrumentMcpServer(server, { serviceName: 'svc', errorRecording: { mode } });
    server.setRequestHandler(CallToolRequestSchema, async () => {
      const e = new Error(spec.message);
      e.name = spec.name;
      // A real V8 stack would make the fixture machine-dependent, so the stack is always pinned.
      e.stack = spec.stack ?? undefined;
      if (spec.code !== undefined) e.code = spec.code;
      throw e;
    });
    const handler = server._requestHandlers.get('tools/call');
    await handler({ method: 'tools/call', params: { name: 'echo', arguments: {} } }, { requestId: 1 }).catch(() => {});
    const [span] = exporter.getFinishedSpans();
    const ev = span.events.find((e) => e.name === 'exception');
    const out = {
      eventAttributes: ev ? { ...ev.attributes } : null,
      statusCode: span.status.code === SpanStatusCode.ERROR ? 'ERROR' : String(span.status.code),
      statusMessage: span.status.message ?? null,
      errorType: span.attributes['error.type'],
    };
    return out;
  } finally {
    await provider.shutdown();
    trace.disable();
    context.disable();
  }
}

const ER_STACK = 'Error: boom\n    at handler (/srv/app/src/tool.js:10:5)\n    at run (node:internal/x.js:1:1)';

async function buildErrorRecordingCases() {
  const specs = [
    ['basic', { name: 'TypeError', message: 'boom 12345 at /srv/x.js' }],
    ['with-stack', { name: 'TypeError', message: 'boom', stack: ER_STACK }],
    ['code-beats-name', { name: 'Error', message: 'boom', code: 'ECONNREFUSED' }],
    ['empty-message', { name: 'Error', message: '' }],
    ['no-name-uses-error', { name: undefined, message: 'm' }],
    ['secret-in-message', { name: 'Error', message: 'call failed token=abc123 Bearer abcdefghijklmnopqrstuvwxyz012345' }],
    ['secret-in-stack', { name: 'Error', message: 'm', stack: 'Error: m\n    at f (https://u:p4ssw0rd@host/x.js:1:1)' }],
    ['message-4096-exact', { name: 'Error', message: 'a'.repeat(4096) }],
    ['message-4097', { name: 'Error', message: 'a'.repeat(4097) }],
    ['message-9000', { name: 'Error', message: 'b'.repeat(9000) }],
    ['secret-straddles-4096', { name: 'Error', message: 'c'.repeat(4090) + ' sk-abcdefghijklmnopqrstuvwxyz1234 tail' }],
    ['astral-straddles-4096', { name: 'Error', message: 'd'.repeat(4095) + '😀😀 tail' }],
    ['secret-beyond-double-cap', { name: 'Error', message: 'e'.repeat(8200) + ' password=hunter2' }],
    ['stack-16384-plus', { name: 'Error', message: 'm', stack: 'Error: m\n' + '    at f (/a/b.js:1:1)\n'.repeat(1200) }],
    ['long-class-name', { name: 'N'.repeat(300), message: 'm' }],
    ['long-code', { name: 'Error', message: 'm', code: 'C'.repeat(300) }],
    ['normalized-ids', { name: 'Error', message: 'user 123e4567-e89b-12d3-a456-426614174000 missing in /var/lib/x row 99999' }],
    ['lone-surrogate', { name: 'Error', message: 'x \ud800 y' }],
  ];
  const cases = [];
  for (const mode of ['full', 'normalized', 'none']) {
    for (const [id, spec] of specs) {
      const r = await recordedException(mode, spec);
      const ea = r.eventAttributes;
      const expect = {
        errorType: r.errorType,
        status: r.statusCode,
        statusMessage: r.statusMessage,
        event: ea
          ? {
              type: ea['exception.type'] ?? null,
              message: ea['exception.message'] ?? null,
              ...(mode === 'full' ? { stacktrace: ea['exception.stacktrace'] ?? null } : {}),
            }
          : null,
      };
      cases.push({
        id: `${mode}:${id}`,
        input: { mode, error: { name: spec.name ?? null, message: spec.message, stack: spec.stack ?? null, code: spec.code ?? null } },
        expect,
        // A JS Error can have an undefined `name`; a Python exception always has a class name.
        languages: spec.name === undefined ? ['js'] : ['js', 'py'],
      });
    }
  }
  return cases;
}

function wrap(kind, cases) {
  return {
    schema: 1,
    kind,
    note: 'Generated by packages/core/scripts/gen-conformance.mjs by running the unmodified core. Do not edit by hand.',
    cases,
  };
}

export async function buildAll() {
  return {
    'contract.json': await buildContract(),
    'patterns.json': buildPatterns(),
    'cases/normalize.json': wrap('normalize', buildNormalizeCases()),
    'cases/tool-error.json': wrap('tool-error', buildToolErrorCases()),
    'cases/channel.json': wrap('channel', buildChannelCases()),
    'cases/classify.json': wrap('classify', buildClassifyCases()),
    'cases/error-recording.json': wrap('error-recording', await buildErrorRecordingCases()),
    'cases/tool-hash.json': wrap('tool-hash', buildToolHashCases()),
    'cases/secret-types.json': wrap('secret-types', buildSecretTypeCases()),
    'cases/secret-scan.json': wrap('secret-scan', buildSecretScanCases()),
    'cases/auth.json': wrap('auth', buildAuthCases()),
    'cases/sensitive-tools.json': wrap('sensitive-tools', buildSensitiveToolCases()),
    'cases/integrity-tracker.json': wrap('integrity-tracker', buildIntegrityTrackerCases()),
    'cases/call-time.json': wrap('call-time', buildCallTimeCases()),
    'cases/failure-kind.json': wrap('failure-kind', buildFailureKindCases()),
    'cases/tool-name.json': wrap('tool-name', buildToolNameCases()),
    'cases/auth-count.json': wrap('auth-count', buildAuthCountCases()),
    'cases/caller-hash.json': wrap('caller-hash', buildCallerHashCases()),
    'cases/content-types.json': wrap('content-types', buildContentTypeCases()),
    'cases/content-scan.json': wrap('content-scan', buildContentScanCases()),
    'cases/description-scan.json': wrap('description-scan', buildDescriptionScanCases()),
  };
}

export function serialize(obj) {
  return JSON.stringify(obj, null, 2) + '\n';
}

async function main() {
  const check = process.argv.includes('--check');
  const files = await buildAll();
  let dirty = false;
  for (const [rel, obj] of Object.entries(files)) {
    const file = path.join(CONFORMANCE_DIR, rel);
    const text = serialize(obj);
    if (check) {
      let current = '';
      try {
        current = readFileSync(file, 'utf8');
      } catch {}
      if (current !== text) {
        dirty = true;
        console.error(`conformance: ${rel} is out of date`);
      }
    } else {
      writeFileSync(file, text);
      console.log(`wrote ${path.relative(process.cwd(), file)}`);
    }
  }
  if (check && dirty) {
    console.error('Run: node packages/core/scripts/gen-conformance.mjs');
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
