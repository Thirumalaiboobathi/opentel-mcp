# Changelog

## 0.5.0

### Added

- **Security panel for opentel-mcp 0.19.0**: the suspected rug-pull event shown prominently, calls by pin status,
  definition hashes grouped by `service.instance.id` ("3 agree, 1 differs"), pin age on mismatches, caller hash
  prefixes on sensitive calls, and PII / `suspicious_pattern` types and counts. Read-only; hashes and caller ids are
  shown as 12-character prefixes.
- The receiver and in-process collector keep `service.instance.id` and `service.version` from the resource on
  retained spans, and the event whitelist covers the new events (types as short string lists only).

### Changed

- Requires `opentel-mcp` ^0.19.0 for the new panels; older cores simply show fewer sections.

### Compatibility

- **0.5.0 with core 0.18.x: works.** Verified by ingesting a packed core 0.18.1 server into a packed 0.5.0 dashboard
  (spans, `mcp.audit.sensitive_call` and `pin_mismatch` events shown; the new panel sections are empty). The peer range
  (`opentel-mcp >=0.8.0 <1.0.0`) is unchanged.
- **Core 0.19.0 with ui 0.4.x: works, with less detail.** Verified the same way with 0.4.1: spans and attributes are
  ingested; 0.4.1 does not display events it does not know (for example `mcp.tool.integrity.unknown_name`).

## 0.4.1

### Fixed

- **Resources & prompts now fill from a live server.** The in-process
  collector and the OTLP receiver only admitted `tools/call` spans (plus
  `tools/list` with a security event), so spans from core's opt-in
  `coverage: { resources, prompts }` (`resources/read`, `resources/list`,
  `resources/templates/list`, `prompts/get`, `prompts/list`) appeared only in
  `--demo`. Both paths now admit them. They keep only the method, the prompt
  name, timing, status and `error.type` (no events, no other attributes), and
  everything else still counts only `tools/call`: the hero stat, matrix,
  summary, health grades and the silent-failure feed are unchanged. Resource
  URIs and prompt arguments are not sent by core and are not stored or shown.
  They share the span ring buffer with tool calls.
- **`package.json`:** the `bin` path is normalized (`bin/opentel-mcp-ui.js`),
  which silences npm's "auto-corrected some errors" warning on publish.
- **No deprecation warnings on install.** The dashboard's test and type
  dependencies moved from the deprecated `@opentelemetry/sdk-trace-node` /
  `-base` to `@opentelemetry/sdk-trace`. The package still has no runtime
  dependencies, and the peer range (`opentel-mcp >=0.8.0 <1.0.0`) accepts
  core 0.18.1.

### Release process

- **First release published with npm provenance via the release workflow.**
  0.4.0 (and earlier) were published manually and carry no provenance.

## 0.4.0

A read-only **Security** section for opentel-mcp core 0.18.0's security
signals. Everything new is hidden against older cores (the peer range is
unchanged: `opentel-mcp >=0.8.0 <1.0.0`, which includes 0.18.0).

### Security

- **Security section (ADR 033).** Shows, only when spans carry the signals:
  **tool definitions** (changed since first seen, pin mismatch, added or
  removed tool, with 12-character hash prefixes and the time), **secret-shaped
  output** (per tool, results and types), **auth failures** (per tool, with a
  burst highlighted at 5 or more within a minute; computed in the browser,
  fixed threshold), **sensitive tool calls** (per tool, by outcome) and
  **clock skew** (largest producer lead per tool). It is detection, not
  enforcement. It has no controls and acts on nothing; every value is
  rendered as text, never HTML.
- **Whitelisted span events are carried.** `SerializedSpan` gains an optional
  `events` field holding only the security events core emits (integrity events
  and the sensitive-call audit event), reduced to their known attribute keys
  with string (up to 256 characters), finite-number or boolean values, at most
  32 per span. Everything else is dropped. A `tools/list` span is admitted only
  when it carries one of these events, so ordinary `tools/list` traffic never
  competes with tool calls for the buffer, and it never counts as a tool call.
- **`--demo` tells the security story** on the existing fixture (the 42 / 7 / 11
  mix and the per-tool grades do not move): a pinned tool whose definition
  changed, secret-shaped output, an auth-failure burst, sensitive calls and a
  skewed quote. The fixture contains no key or secret in any form; the leak is
  represented only by its derived signal.
- No new endpoint and no new input beyond the existing `POST /v1/traces`;
  loopback binding, Origin/Host checks, the 8 MiB limit and the CSP are
  unchanged.

### Internal

- Test tooling moved from vitest 5 (Node 22.12+) to vitest 4.1.12 so the
  suites run on Node 20 as well (`engines` unchanged).

## 0.3.0

Staleness: with opentel-mcp core 0.17.0+, the dashboard shows when a tool
returned data older than its own freshness limit, a failure standard OTel
renders as a clean 200 OK. Suggested by the r/mcp community. Everything
new is hidden against older cores. The peer range is unchanged
(`opentel-mcp >=0.8.0 <1.0.0`, which includes 0.17.0).

### Added

- **Stale data in the feed.** Rows show the data's age ("data 4m old")
  when core reported it. A new **Stale data** filter lists stale responses
  across all tools, each with the side-by-side comparison: "Standard OTel
  would show: 200 OK · no error" vs "opentel-mcp detected: data 4m old ·
  limit 5s".
- **Stale-data rate, the fifth health-grade signal.** Stale responses ÷
  responses with a `fresh` or `stale` verdict, with the same A–F bounds as
  the failure rates. Tools with fewer than 10 such responses (including
  every tool that doesn't report freshness) get n/a and are graded on the
  other four. `docs/health-grades.md` is updated and still checked against
  the code.
- **Stale count in the Tool health panel:** "N stale responses across M
  tools".
- **A stale-data line under the headline:** "N responses served stale data
  across M tools". Clicking it opens the feed's Stale data view. Hidden
  when nothing is stale, and on older cores.
- **Demo:** two market-data tools, `get_quote` (5 s window: 10 fresh, 3
  stale, 1 malformed) and `get_daily_bars` (fresh until the session
  closes: 10 fresh, 1 stale, 1 with no freshness data). The demo now has 86
  tool calls (68 successes, 7 visible failures, 11 silent failures); the
  silent-failure headline is unchanged (11 of 18). `get_quote` grades D and
  `get_daily_bars` C, both on stale data alone.

### Fixed

- **Spans could be counted twice on page load.** The page loads the span
  history and opens the live stream, and the stream replays the buffer on
  connect; when the history arrived first, every span already buffered
  showed up twice (doubling feed rows, tool call counts and grades' inputs
  until reload). Spans are now de-duplicated by id.

### Security

The dashboard has no login, so these changes make sure only you, on your
own machine, can use it.

- **Still listens on `127.0.0.1` only** (unchanged, now covered by tests).
  There is no `--host` option.
- **Behavior change: requests must be addressed to this machine.** Any
  request whose `Host` header isn't `localhost`, `127.0.0.1` or `[::1]` on
  the dashboard's own port gets `403`. This blocks DNS-rebinding attacks,
  where a website points its own domain at 127.0.0.1 to read your spans.
  If you reach the dashboard through a port forward (SSH, a dev container),
  forward to the **same port number** it listens on (default 4319).
- **Behavior change: other websites can't use the API.** Browser requests
  to `/api/*` and `/v1/traces` from any other origin (including other
  `localhost` ports) get `403`, so a page open in your browser can neither
  read your spans nor post fake ones. Your MCP server's OTLP export is
  unaffected: server-to-server requests carry no `Origin` header.
- **Behavior change: `/v1/traces` accepts OTLP/HTTP JSON only.** Any other
  `Content-Type` gets `415`, with a message saying so; opentel-mcp core's
  `exporterUrl` already sends JSON. Bodies over 8 MiB get `413`; the rest
  of the upload is read and discarded so the sender actually receives the
  413 (rather than a connection reset mid-upload), and a sender still going
  past 64 MiB is disconnected. Malformed
  or deeply nested payloads get `400`, and an aborted upload is dropped;
  neither can crash the server.
- **Strict Content-Security-Policy on the dashboard page.** Only the page's
  own inline script and stylesheet may run, allowed by SHA-256 hash (no
  `'unsafe-inline'`); no external loads, no framing. Hashes are computed
  the way browsers compute them, with CRLF line endings treated as LF, so
  a page built or edited on Windows isn't blocked by its own policy. A custom `spaHtml`
  passed to `withUI()` gets a policy computed from its own inline blocks,
  so one that loads scripts from elsewhere would now be blocked. Every
  response also carries `X-Content-Type-Options: nosniff`.
- Span data (tool names, error types, attribute values) is rendered as
  text, never HTML; a test now renders `<script>` and `<img onerror>`
  payloads to check this.

### Compatibility

- Against a core older than 0.17.0 (no `mcp.tool.freshness.*`
  attributes): no filter, no count, no data age, and grades exactly as in
  0.2.0.

## 0.2.0

A connect screen for a fresh, empty dashboard, per-tool health grades,
the "Errors your agent can't act on" filter and a resources & prompts
panel (both need opentel-mcp core 0.16.0's signals; hidden on older
cores), and tool views that now count only real tool calls. The peer
range is unchanged (`opentel-mcp >=0.8.0 <1.0.0`).

### Added

- **Connect screen.** Without `--demo`, a dashboard that hasn't received
  any spans yet now shows "Connect your server" instead of an empty
  page: this instance's OTLP/HTTP endpoint (`<origin>/v1/traces`), the
  exact `instrumentMcpServer(server, { serviceName, setupNodeSdk: true,
  exporterUrl })` snippet to point a server at it, and a "Waiting for
  spans…" state. It switches to the live dashboard on the first span,
  over the existing SSE stream, with no reload. `--demo` never shows it.
- **Per-tool health grades.** A new "Tool health" panel grades each tool
  A–F from the buffered spans alone (silent-failure rate, error rate,
  thrash episodes, p95 latency; the grade is the worst of the four). Each
  grade's tooltip names the signal that set it. Latency is capped at C, so
  a slow-but-working tool never reads as broken. Tools with fewer than 10
  calls show "Not enough data". Formula and thresholds:
  `docs/health-grades.md`. The `--demo` fixture's spans are reassigned
  across tools (same 42 / 7 / 11 totals) so the demo shows a realistic
  spread of grades.

- **Errors your agent can't act on.** With opentel-mcp core 0.16.0+, the
  silent-failure feed gets a filter, "Errors your agent can't act on
  (N)", for `isError: true` results core flagged as unactionable (no
  content, or under 10 characters of text and nothing else), and marks
  those rows "no actionable detail". Hidden entirely with older cores,
  which never set the attribute, rather than showing a misleading 0. The
  `--demo` fixture includes four.

- **Resources & prompts panel.** With opentel-mcp core 0.16.0's opt-in
  `coverage: { resources, prompts }`, a panel lists `resources/*` and
  `prompts/*` calls by method (and prompt name for `prompts/get`), with
  call and failure counts and error types. Hidden for tools-only servers.
  The `--demo` fixture includes some.

### Fixed

- **Only tool calls count as tool calls.** `/api/summary`, the
  observation matrix, the hero stat, the silent-failure feed and the
  health grades now count only `tools/call` spans (by `mcp.method.name`,
  falling back to the span name). Before, core's default `tools/list`
  spans (schema drift) were counted as successful tool calls, inflating
  the success count; resource/prompt spans would have done the same.
- `--port=0` (any free port) logged `http://localhost:0` instead of the
  port actually bound. The startup log now reads the listening socket's
  address.
- The startup log's setup hint omitted `serviceName`, which opentel-mcp
  core requires with `setupNodeSdk: true`, so copying it threw. It now
  shows the full call with this instance's real endpoint, matching the
  connect screen's snippet.
- `--demo` said "fixture spans, not live detector output" twice: in the
  "Demo data" badge and again under the observation matrix. The badge
  stays; the line under the matrix is gone in demo mode.

## 0.1.1

First-impression fixes found while preparing a demo recording of the
published 0.1.0 release.

### Fixed

- `npx opentel-mcp-ui` (and any install through `node_modules/.bin`)
  started no server and exited silently with no output, because the main-
  module guard (`bin/opentel-mcp-ui.js`) compared `import.meta.url`
  (which always resolves through symlinks) against the raw, un-resolved
  `process.argv[1]` — the `.bin` symlink path itself. The two could never
  match. Now resolved through `fs.realpathSync()` on both sides before
  comparing. `scripts/verify-tarball.js` now runs the packed tarball's
  bin through its installed `node_modules/.bin` symlink (exactly what
  `npx` resolves and executes) rather than the target file's real path
  directly, so this class of regression fails the release gate instead of
  shipping unnoticed; proved against the old code before committing the
  fix.
- `--demo` mode reported all four in-memory trackers (thrash, cost/budget,
  schema drift, ToolOutcome) as `'unknown'`, and the dashboard showed four
  near-identical warning paragraphs telling the user to pass
  `statelessTransport` to `withUI()` — advice that doesn't apply to a demo
  with no server at all. `describeInMemoryTrackerAvailability()`
  (`src/meta.js`) now reports `'live'` for demo mode (the fixture data
  already stands in for live detector output), and `DetectorBanner`
  collapses to one small "Demo data" badge. Outside demo mode, detectors
  that share the exact same reason (the common case) are now collapsed
  into one notice naming all of them, instead of repeating the same
  sentence once per detector.
- The completeness line below the observation matrix
  (`web/data/completeness.ts`) read as backend jargon to a first-time
  user ("session-oriented transport, thrash/budget/schema drift/tool
  outcome tracker state unconfirmed"). Replaced with plain language
  inline; the technical detail (and the `withUI()` hint) moved to a
  `title` tooltip via a new `detail` field, not deleted.
- Each silent-failure feed row's "Standard OTel would show" / "opentel-mcp
  detected" comparison cards clipped at the bottom and overlapped the
  next row's content at every width this was actually checked at,
  including plain desktop widths with no text wrapping involved.
  `VirtualizedList` gives each row a fixed-height, absolutely positioned
  slot; the feed's `ROW_HEIGHT` constant (96px) was shorter than that
  content needed, so overflow bled into the next row's slot.
  `SilentFailureFeed.tsx` now sizes rows per viewport width (116px
  desktop, 184px below a 560px breakpoint), and `SilentFailureFeed.css`
  stacks the two comparison cards into one column below that same
  breakpoint, where side-by-side columns would otherwise leave too little
  width for the pill text to stay on one line. Checked at 1280/1440/1920
  and a ~400px mobile width, light and dark.

### Added

- A hero stat above the detector banner: "`<missed>` of `<total
  failures>` failures were invisible to standard OTel (`<percent>`%)",
  computed from the exact same `MatrixCounts` the observation matrix
  renders (`computeHeroStat()`, `web/data/classify.ts`) so it can never
  drift from the grid below it. Zero failures shows a neutral message,
  never a `NaN%`/`Infinity` divide-by-zero.

## 0.1.0

First published release (ADR 022,
`docs/adr/022-publish-ui.md` in the main repo). This package existed as a
working, `"private": true` scaffold before this release — these entries
cover what changed to make it publishable, not a rebuild from scratch.

### Fixed

- The detector status banner and completeness line showed text written
  for a real server that "hasn't connected yet" (e.g. *"Re-check
  /api/meta after the server connects..."*) even in `--demo` mode, where
  there is no server and never will be one. `describeInMemoryTrackerAvailability()`
  (`src/meta.js`) and `computeCompleteness()` (`web/data/completeness.ts`)
  now short-circuit to demo-specific wording when the standalone CLI's
  own `--demo` flag is set. Scoped narrowly to that flag, not to
  `instrumentedServer` being absent in general: the standalone CLI's
  non-demo mode also runs with no in-process server reference (it only
  ever receives spans over its OTLP/HTTP receiver), and in that case the
  original "re-check after it connects" wording is exactly right — a
  real remote server may just not have started sending yet.
- `server.listen()` (`bin/opentel-mcp-ui.js`, `src/with-ui.js`) now binds
  explicitly to `127.0.0.1`. Previously relied on Node's default host for
  `.listen(port)` with no host argument, which is all interfaces, not
  loopback — the wrong default for something a stranger might `npx` on a
  shared network, now that this is a published, no-auth dashboard. No
  `--host` override: this is a committed default, not a configurable
  convenience.
- An unparseable `--port` value (`bin/opentel-mcp-ui.js`) crashed with
  `ERR_SOCKET_BAD_PORT` instead of degrading. Now warns to stderr and
  falls back to the default (4319), matching this release's
  never-throw-at-startup posture.

### Added

- `--help` / `-h` flag: prints usage and starts no server.
- `/api/meta` now reports a `demo: boolean` field, reflecting the
  standalone CLI's own `--demo` flag — additive to the response shape,
  never breaking an older UI reading a newer core's meta endpoint or vice
  versa (there is no coupling between the two for this field at all; it
  originates and is consumed entirely within this package).
- `README.md` and `LICENSE` (MIT, matching `opentel-mcp` core) — this
  package shipped with neither before being published.

### Changed

- `private: true` removed; published to npm for the first time.
- `peerDependencies.opentel-mcp` stays `>=0.8.0 <1.0.0` — the `<1.0.0`
  ceiling is a known, accepted limitation for this release (see ADR 022),
  not addressed here.
- `devDependencies.opentel-mcp` bumped from `^0.9.0` to `^0.14.0` to match
  the currently-published core version this package was actually
  developed and tested against (npm workspaces already resolved the real
  `0.14.0` regardless of this string — housekeeping, not a behavior
  change).
- `files` now explicitly lists `README.md`, `CHANGELOG.md`, `LICENSE`
  alongside the existing `src`, `bin`, `dist`.

### Known follow-ups (not fixed in this release)

- `demo-fixture.js`'s `makeSpan()` sets `argumentCount` and
  `attributes['mcp.tool.argument_count']` from two different counters,
  so they disagree on every fixture span. Currently invisible — nothing
  in `web/` renders `argumentCount` — so this is tracked, not fixed.
- The `<1.0.0` peer ceiling on `opentel-mcp` will need revisiting before
  core reaches 1.0.
- No core-version-aware reason string exists yet for "this core version
  predates a signal this UI knows how to show" — today that case reads
  identically to any other `'unknown'` detector status.
