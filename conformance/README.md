# Shared conformance suite

Language-neutral fixtures that pin the telemetry contract of **opentel-mcp core (JS)** and make the
**Python port** (`packages/python`) prove it matches. Design: [ADR 028](../docs/adr/028-python-port.md),
Decision 6.

JS is the source of truth. Every `expect` value below was produced by running the **unmodified** core
functions; nothing in here is hand-computed except `cases/thrown.py.json`.

```
conformance/
  contract.json            span/attribute/metric names, units, descriptions, label keys, allowlists, caps
  patterns.json            the SECRET_STEPS / NORMALIZE_STEPS / classifier regex sources and flags, and the
                           classifier name/code/status tables (so a regex edit in core is visible to Python)
  cases/
    normalize.json         raw message  -> scrubbed text, normalized message
    tool-error.json        isError result + context -> fingerprint, signature, category, channel, span attributes
    channel.json           result / {code, message} -> failure channel
    classify.json          stack-less thrown record (name/code/status/message) -> category, fingerprint, channel
    error-recording.json   (mode, error) -> exception event, status message, error.type
    tool-hash.json         tool definition JSON text -> exact "sha256:<64 hex>" (or null), incl. UTF-16 key order, numbers
    secret-types.json      text -> secret types and match count (detectSecretTypes)
    secret-scan.json       tool result + maxScanBytes -> types, count, truncated (UTF-16 code-unit budget, windows)
    auth.json              failed call -> does mcp.tool.auth_failures increment (category == "auth")
    sensitive-tools.json   sensitiveTools patterns + tool names -> match / no match, compiled size
    integrity-tracker.json sequences of tools/list observations + pins -> edge-triggered findings, violations
    call-time.json         pins + listings + calls (with a fixed clock) -> pin status, hashes, pin age, rug-pull
    failure-kind.json      category / channel / auth-shape -> which failures may raise the rug-pull composite
    caller-hash.json       salt + subject, JWT tokens, auth info -> mcp.caller.id_hash (contract v3)
    content-types.json     text -> PII / suspicious_pattern types and counts (hits and near-misses)
    content-scan.json      tool result + budget -> types, count, truncated
    description-scan.json  tool definitions + options -> description-flagged events
    thrown.py.json         Python only: synthetic frames -> stack signature, fingerprint (hand-written)
  gen_thrown_py.py         writes cases/thrown.py.json
```

## Case format

```json
{ "id": "...", "input": { ... }, "ctx": { "toolName": "...", "origin": "tool_error", "cwd": "/fixed/cwd" },
  "expect": { ... }, "languages": ["js", "py"] }
```

`languages` says which implementations must pass the case. Strings containing lone surrogates use `\uXXXX`
escapes, which both `JSON.parse` and `json.loads` preserve.

## Who asserts what

| | |
|---|---|
| JS | `packages/core/test/conformance.test.js` runs every `js` case against core; `conformance.contract.test.js` asserts `contract.json` equals what core exports and registers |
| Python | `packages/python/tests/conformance/` runs every `py` case; `tests/test_contract.py` mirrors `contract.json`; `test_regex_source_parity.py` compares the Python regex tables to `patterns.json` |

## Contract version

`contract.json` carries `contractVersion` (an integer, constant `CONTRACT_VERSION` in
`packages/core/scripts/gen-conformance.mjs`). Both test suites assert it against their own constant. Bump it **by
hand, only when the contract changes** (a name, label key, cap, option or fixture semantics). `coreVersion` is
informational: a core patch release regenerates it but never obliges Python to change. Python's constant is
`opentel_mcp._contract.CONTRACT_VERSION`; bump both in the same PR.

## Regenerating

Whenever core's behaviour, a regex or the contract changes on purpose:

```sh
node packages/core/scripts/gen-conformance.mjs          # rewrite the fixtures from current core
node packages/core/scripts/gen-conformance.mjs --check  # CI: fail if they are stale
```

The JS tests fail until the files are regenerated, and the regenerated diff is what tells the Python port
what to follow. Reviewers: **a diff in this directory is a contract change.**

## Adding a case

Add the *input* to the matching list in `packages/core/scripts/gen-conformance.mjs`, regenerate, and commit
both. Never edit an `expect` by hand: if core is wrong, fix core. Python-only stack cases go in
`gen_thrown_py.py`.

## Documented differences (not failures)

* `mcp.failure.validation_paths` (ADR 009) is deferred in Python (`contract.json` → `span.deferredInPython`).
* Thrown-error fingerprints and stack signatures can never equal JS ones (a Python traceback is not a V8
  stack); they are covered by `thrown.py.json` instead.
* `error-recording.json` cases whose JS error has no `name` are `js`-only (a Python exception always has one).
* `cases/tool-name.json` and `cases/auth-count.json` (ADR 039, core 0.19.0 / Python 0.3.0): untrusted tool names (sanitize, hash, placeholder, pre-listing cap) and the `auth_failures` rule (`auth` category OR auth-shaped). `patterns.json` → `toolNamePatterns` pins the two regex sources.
* The core 0.18.0 security signals (clock skew, tool definition integrity, secret leak detection, auth failure
  counter, sensitive tool auditing; ADRs 027 amendment, 029 to 032) are **JS-only**. They are listed under
  `contract.json` → `jsOnly` (ADR 034), not in `metrics` or `span.attributes`, and
  `packages/python/tests/test_js_only_signals.py` fails if the Python package starts emitting any of them without
  moving the entry into the contract proper.
