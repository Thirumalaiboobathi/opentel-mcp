"""Tool definition integrity ("rug pull" detection), a port of ``tool-integrity/*`` (ADR 029).

* :func:`compute_tool_definition_hash` -- ``"sha256:" + <64 hex>`` over a canonical JSON serialization of exactly the
  text and structure a model reads to decide what a tool does: ``name``, ``title``, ``description``, ``inputSchema``,
  ``outputSchema``, ``annotations`` (each only when present). The canonical text must be **byte-identical** with the JS
  implementation, so it reproduces JavaScript's rules rather than Python's ``json.dumps``:

  - object keys sorted by UTF-16 code unit (not by code point: an astral key sorts before U+E000..U+FFFF),
  - array order kept, no whitespace,
  - ``JSON.stringify`` string escaping (lower-case ``\\u00xx``, lone surrogates escaped, U+2028/9 and DEL raw),
  - ECMAScript ``Number::toString`` for numbers (``1`` and ``1.0`` are the same; ``-0`` is ``0``; ``1e21`` is
    ``1e+21``; integers beyond 2**53 are rounded to a double first, as ``JSON.parse`` would; non-finite -> ``null``),
  - no Unicode normalization, and a key named ``__proto__`` is hashed like any other.

* :class:`ToolIntegrityTracker` -- pure, edge-triggered change / pin-mismatch / added / removed detection.
* :class:`ToolIntegrityObserver` -- the OpenTelemetry glue: events on the ``tools/list`` span, the
  ``mcp.tool.integrity_violations`` counter and the dev-mode ``pins`` snippet.

Only tool names and hashes ever leave this module: never description, schema or annotation text.
"""

from __future__ import annotations

import contextlib
import hashlib
import json
import logging
import math
import re
import sys
import time
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from typing import Any

from opentelemetry.trace import Span

from . import _contract as c
from ._jsre import to_u16

logger = logging.getLogger("opentel_mcp")

#: Nesting deeper than this is treated as unhashable (also stops cyclic structures).
MAX_DEPTH = 256
_HASH_RE = re.compile(c.TOOL_HASH_PATTERN)
_SURROGATE_RANGE = range(0xD800, 0xE000)


# --------------------------------------------------------------------------------------------------------------
# canonical JSON (ECMAScript JSON.stringify, keys sorted by UTF-16 code unit)
# --------------------------------------------------------------------------------------------------------------

_ESCAPES = {'"': '\\"', "\\": "\\\\", "\b": "\\b", "\f": "\\f", "\n": "\\n", "\r": "\\r", "\t": "\\t"}


def js_quote(s: str) -> str:
    """``JSON.stringify(s)`` for a string (well-formed JSON.stringify: lone surrogates become ``\\udxxx``)."""
    out = ['"']
    for ch in s:
        esc = _ESCAPES.get(ch)
        if esc is not None:
            out.append(esc)
            continue
        cp = ord(ch)
        if cp < 0x20 or cp in _SURROGATE_RANGE:
            out.append(f"\\u{cp:04x}")
        else:
            out.append(ch)
    out.append('"')
    return "".join(out)


def js_number(value: int | float) -> str:
    """``JSON.stringify(number)``: ECMAScript ``Number::toString`` for finite values, ``null`` otherwise."""
    try:
        x = float(value)  # int -> nearest double, exactly what JSON.parse yields for the same digits
    except OverflowError:
        return "null"
    if x != x or x in (float("inf"), float("-inf")):
        return "null"
    if x == 0:
        return "0"  # also -0
    sign = "-" if x < 0 else ""
    x = abs(x)
    d = Decimal(repr(x))  # repr is the shortest round-trip digit string, like ECMAScript's
    _, raw_digits, exp = d.as_tuple()
    digits = "".join(map(str, raw_digits))
    stripped = digits.rstrip("0")
    exp = int(exp) + (len(digits) - len(stripped))
    digits = stripped or "0"
    k = len(digits)
    n = k + exp  # value = 0.digits * 10**n
    if k <= n <= 21:
        body = digits + "0" * (n - k)
    elif 0 < n <= 21:
        body = digits[:n] + "." + digits[n:]
    elif -6 < n <= 0:
        body = "0." + "0" * (-n) + digits
    else:
        e = n - 1
        mant = digits if k == 1 else digits[0] + "." + digits[1:]
        body = f"{mant}e{'+' if e >= 0 else '-'}{abs(e)}"
    return sign + body


def _canonical(value: Any, depth: int) -> str:
    if depth > MAX_DEPTH:
        raise RecursionError("too deep")
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, str):
        return js_quote(value)
    if isinstance(value, (int, float)):
        return js_number(value)
    if isinstance(value, (list, tuple)):
        return "[" + ",".join(_canonical(v, depth + 1) for v in value) + "]"
    if isinstance(value, Mapping):
        items: list[tuple[str, Any]] = []
        for key in value:
            if not isinstance(key, str):
                raise TypeError("non-string key")
            items.append((key, value[key]))
        items.sort(key=lambda kv: to_u16(kv[0]))  # UTF-16 code-unit order == Array.prototype.sort() default
        return "{" + ",".join(f"{js_quote(k)}:{_canonical(v, depth + 1)}" for k, v in items) + "}"
    raise TypeError(f"not JSON: {type(value).__name__}")


# Python-model attribute spellings per hashed field (mcp 1.x uses camelCase attributes, 2.x snake_case).
_ATTRS: dict[str, tuple[str, ...]] = {
    "name": ("name",),
    "title": ("title",),
    "description": ("description",),
    "inputSchema": ("inputSchema", "input_schema"),
    "outputSchema": ("outputSchema", "output_schema"),
    "annotations": ("annotations",),
}


def _field(definition: Any, name: str) -> Any:
    """The raw value of a hashed field, or ``_ABSENT``.

    A ``Mapping`` is read key by key (``None`` is PRESENT: JS keeps ``null``). A Python model (mcp ``Tool``) uses ``None``
    for "not provided", which the wire omits, so ``None`` means absent there. Never raises past the caller's guard.
    """
    if isinstance(definition, Mapping):
        return definition.get(name, _ABSENT)  # type: ignore[no-any-return]
    for attr in _ATTRS[name]:
        value = getattr(definition, attr, None)
        if value is not None:
            if name == "annotations" and not isinstance(value, Mapping):
                dump = getattr(value, "model_dump", None)
                if callable(dump):
                    value = dump(by_alias=True, mode="json", exclude_none=True)
            return value
    return _ABSENT


class _Absent:
    __slots__ = ()


_ABSENT: Any = _Absent()


def canonical_tool_definition(definition: Any) -> str | None:
    """The canonical JSON text that is hashed, or ``None`` when it cannot be produced. Never log or export it."""
    try:
        if definition is None or isinstance(definition, (str, bytes, int, float, bool)):
            return None
        if isinstance(definition, (list, tuple)):
            # JS: typeof [] === "object" and an array has none of the hashed fields, so it hashes like {} (a quirk
            # pinned by the shared fixture ``not-an-object-array``).
            return _canonical({}, 0)
        if (
            not isinstance(definition, Mapping)
            and not hasattr(definition, "__dict__")
            and not hasattr(definition, "__slots__")
        ):
            return None
        picked: dict[str, Any] = {}
        for name in c.HASHED_DEFINITION_FIELDS:
            value = _field(definition, name)
            if value is not _ABSENT:
                picked[name] = value
        return _canonical(picked, 0)
    except Exception:
        return None


def compute_tool_definition_hash(definition: Any) -> str | None:
    """``"sha256:" + <64 hex>`` over the canonical JSON of a tool definition; byte-identical with the JS package.

    ``definition`` is one entry of a ``tools/list`` response: a mapping (``{"name": ..., "inputSchema": ...}``) or an
    mcp ``Tool`` model. Covers ``name``, ``title``, ``description``, ``inputSchema``, ``outputSchema`` and
    ``annotations`` (those present); ``_meta``, ``icons`` and vendor keys are not covered. Use it to compute the values
    for ``tool_integrity={"pins": {...}}``. Never raises; returns ``None`` for something that is not a hashable
    definition (not an object, cyclic or deeper than 256 levels, not JSON-representable).
    """
    text = canonical_tool_definition(definition)
    if text is None:
        return None
    return c.TOOL_HASH_PREFIX + hashlib.sha256(text.encode("utf-8")).hexdigest()


# --------------------------------------------------------------------------------------------------------------
# option
# --------------------------------------------------------------------------------------------------------------


@dataclass(frozen=True)
class PinMeta:
    """ADR 035: optional metadata of a pin. ``pinned_at_ms`` is epoch milliseconds."""

    pinned_at_ms: int | None = None
    note: str | None = None


@dataclass(frozen=True)
class ToolIntegrityConfig:
    enabled: bool = False
    pins: Mapping[str, str] = field(default_factory=dict)
    pin_meta: Mapping[str, PinMeta] = field(default_factory=dict)


#: Only strict ISO-8601 ``pinnedAt`` strings are accepted, so both runtimes read the same instant.
_ISO_PINNED_AT = re.compile(
    r"^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:\d{2}))?$",
    re.ASCII,
)


def parse_pinned_at(value: Any) -> int | None:
    """``pinnedAt`` (ISO-8601 string, or epoch milliseconds) -> epoch ms, or ``None`` when invalid."""
    try:
        if isinstance(value, bool):
            return None
        if isinstance(value, (int, float)):
            return int(value) if value == value and value >= 0 and abs(value) != float("inf") else None
        if not isinstance(value, str):
            return None
        m = _ISO_PINNED_AT.match(value)
        if m is None:
            return None
        year, month, day, hh, mm, ss, frac, zone = m.groups()
        tz = timezone.utc
        if zone and zone != "Z":
            sign = 1 if zone[0] == "+" else -1
            tz = timezone(sign * timedelta(hours=int(zone[1:3]), minutes=int(zone[4:6])))
        moment = datetime(
            int(year), int(month), int(day), int(hh or 0), int(mm or 0), int(ss or 0), 0, tzinfo=tz
        )
        ms = int(moment.timestamp()) * 1000 + (int((frac or "0").ljust(3, "0")) if frac else 0)
        return ms if ms >= 0 else None
    except Exception:
        return None


def parse_pin_entry(entry: Any) -> tuple[str, PinMeta, bool] | None:
    """One pin entry: ``"sha256:..."`` (legacy) or ``{hash, pinnedAt?, note?}``. -> ``(hash, meta, bad_pinned_at)``."""
    if isinstance(entry, str):
        return (entry, PinMeta(), False) if _HASH_RE.fullmatch(entry) else None
    if not isinstance(entry, Mapping):
        return None
    digest = entry.get("hash")
    if not isinstance(digest, str) or not _HASH_RE.fullmatch(digest):
        return None
    pinned_at_ms: int | None = None
    bad = False
    if "pinnedAt" in entry and entry["pinnedAt"] is not None:
        pinned_at_ms = parse_pinned_at(entry["pinnedAt"])
        bad = pinned_at_ms is None
    note = entry.get("note")
    note_text = note[: c.MAX_PIN_NOTE_LENGTH] if isinstance(note, str) else None
    return digest, PinMeta(pinned_at_ms, note_text), bad


def load_pins_file(path: Any, warn: Callable[..., None]) -> dict[str, Any] | None:
    """Load the versioned pins file (docs/security/pins-format.md). Never raises; warns once and returns ``None``."""
    try:
        with open(path, encoding="utf-8") as handle:
            doc = json.load(handle)
        if (
            not isinstance(doc, dict)
            or doc.get("version") != c.PINS_FILE_VERSION
            or isinstance(doc.get("version"), bool)
            or not isinstance(doc.get("pins"), dict)
        ):
            warn(
                "tool_integrity:pins_file_shape",
                "opentel-mcp: tool_integrity['pins_file'] must be a version %d pins document; ignoring it. "
                "See docs/security/pins-format.md.",
                c.PINS_FILE_VERSION,
            )
            return None
        return dict(doc["pins"])
    except Exception:
        with contextlib.suppress(Exception):
            warn(
                "tool_integrity:pins_file_read",
                "opentel-mcp: tool_integrity['pins_file'] could not be read or parsed; ignoring it. "
                "See docs/security/pins-format.md.",
            )
        return None


def resolve_tool_integrity_config(value: Any, warn: Callable[..., None]) -> ToolIntegrityConfig:
    """Resolve ``tool_integrity``. Never raises; invalid input warns once (naming the option, never a value)."""
    try:
        if value is None:
            return ToolIntegrityConfig()
        if not isinstance(value, Mapping):
            warn(
                "tool_integrity:shape",
                "opentel-mcp: tool_integrity must be a dict like {'enabled': True}; ignoring it. See ADR 029.",
            )
            return ToolIntegrityConfig()
        enabled = False
        pins: dict[str, str] = {}
        pin_meta: dict[str, PinMeta] = {}
        raw_enabled = value.get("enabled")
        if raw_enabled is not None:
            if isinstance(raw_enabled, bool):
                enabled = raw_enabled
            else:
                warn(
                    "tool_integrity:enabled",
                    "opentel-mcp: tool_integrity['enabled'] must be a bool; tool integrity stays off. See ADR 029.",
                )
        raw_pins = value.get("pins")
        pins_file = value.get("pins_file")
        if isinstance(pins_file, (str, bytes)) or hasattr(pins_file, "__fspath__"):
            if pins_file:
                from_file = load_pins_file(pins_file, warn)
                if from_file is not None:
                    inline = dict(raw_pins) if isinstance(raw_pins, Mapping) else {}
                    raw_pins = {**from_file, **inline}
        elif pins_file is not None:
            warn(
                "tool_integrity:pins_file",
                "opentel-mcp: tool_integrity['pins_file'] must be a non-empty string path; ignoring it. "
                "See docs/security/pins-format.md.",
            )
        if raw_pins is not None:
            if not isinstance(raw_pins, Mapping):
                warn(
                    "tool_integrity:pins_shape",
                    "opentel-mcp: tool_integrity['pins'] must be a dict of tool name -> 'sha256:<64 hex>'; "
                    "ignoring it. See ADR 029.",
                )
            else:
                skipped = 0
                bad_pinned_at = 0
                names = list(raw_pins)
                if len(names) > c.MAX_PINS:
                    skipped += len(names) - c.MAX_PINS
                for name in names[: c.MAX_PINS]:
                    parsed = parse_pin_entry(raw_pins[name]) if isinstance(name, str) else None
                    if parsed is None:
                        skipped += 1
                        continue
                    pins[name] = parsed[0]
                    if parsed[1].pinned_at_ms is not None or parsed[1].note is not None:
                        pin_meta[name] = parsed[1]
                    if parsed[2]:
                        bad_pinned_at += 1
                if bad_pinned_at:
                    warn(
                        "tool_integrity:pinned_at",
                        "opentel-mcp: tool_integrity['pins']: %d pinnedAt value(s) were not valid ISO-8601 dates and "
                        "were ignored. See ADR 035.",
                        bad_pinned_at,
                    )
                if skipped:
                    warn(
                        "tool_integrity:pins",
                        "opentel-mcp: tool_integrity['pins']: %d entr%s skipped (each value must be "
                        "sha256:<64 lowercase hex> or {hash, pinnedAt?, note?}, and at most %d pins are used). See ADR 029.",
                        skipped,
                        "y was" if skipped == 1 else "ies were",
                        c.MAX_PINS,
                    )
        return ToolIntegrityConfig(enabled, pins, pin_meta)
    except Exception:
        with contextlib.suppress(Exception):
            warn(
                "tool_integrity:read",
                "opentel-mcp: could not read the tool_integrity option; tool integrity stays off. See ADR 029.",
            )
        return ToolIntegrityConfig()


# --------------------------------------------------------------------------------------------------------------
# tracker (pure)
# --------------------------------------------------------------------------------------------------------------


@dataclass
class Finding:
    kind: str  # changed | pin_mismatch | added | removed
    tool: str
    old_hash: str | None = None
    new_hash: str | None = None
    expected: str | None = None
    actual: str | None = None
    pin_age_ms: int | None = None


@dataclass
class Observation:
    findings: list[Finding] = field(default_factory=list)
    #: Tools that newly reported ``changed`` and/or ``pin_mismatch`` (once each).
    violation_tools: list[str] = field(default_factory=list)
    #: The hashes of the first observation that produced any (a complete listing); otherwise ``None``.
    first_snapshot: dict[str, str] | None = None


@dataclass
class _Entry:
    first: str
    last: str
    reported_changed: str | None = None
    reported_pin: str | None = None
    armed: bool = False


def _name_of(tool: Any) -> Any:
    if isinstance(tool, Mapping):
        return tool.get("name")
    return getattr(tool, "name", None)


@dataclass(frozen=True)
class CallView:
    """ADR 035: what a ``tools/call`` span learns from the cached hashes."""

    pin_status: str
    definition_hash: str | None
    pinned_hash: str | None
    unknown_name: bool


@dataclass(frozen=True)
class RugPull:
    tool: str
    pinned_hash: str
    observed_hash: str
    pin_age_ms: int | None
    error_category: str


def _js_round(value: float) -> int:
    """``Math.round``: half rounds up."""
    return math.floor(value + 0.5)


def integrity_failure_kind(category: str, channel: str | None, auth_shaped: bool) -> str | None:
    """Which failures may raise the rug-pull composite: validation and unknown-name only, never auth-shaped."""
    if auth_shaped or category == "auth":
        return None
    if channel == "protocol.not_found":
        return "unknown_name"
    if category == "validation" or channel == "protocol.input":
        return "validation"
    return None


class ToolIntegrityTracker:
    """State per server instance (not per session). Events are edge-triggered: they fire when a tool's classification
    changes, so a persistent mismatch is reported once per distinct hash, not on every ``tools/list``."""

    def __init__(
        self,
        pins: Mapping[str, str],
        pin_meta: Mapping[str, PinMeta] | None = None,
        now_ms: Callable[[], float] | None = None,
    ) -> None:
        self._pins = dict(pins)
        self._pin_meta = dict(pin_meta or {})
        self._now_ms = now_ms if now_ms is not None else (lambda: time.time() * 1000.0)
        #: True once a complete (unpaginated) listing was observed (ADR 035: only then can a name be "unknown").
        self._listed = False
        self._tools: dict[str, _Entry] = {}
        #: Tool names (in listing order, like a JS Set) of the last COMPLETE listing, or ``None`` before one.
        self._present: dict[str, None] | None = None
        self._current: dict[str, str] = {}
        self._snapshot_taken = False

    def _pin_age(self, tool: str) -> int | None:
        meta = self._pin_meta.get(tool)
        if meta is None or meta.pinned_at_ms is None:
            return None
        return max(0, _js_round(self._now_ms() - meta.pinned_at_ms))

    def lookup(self, tool_name: Any) -> CallView | None:
        """ADR 035: the call-time view of one tool from the cached hashes. Never hashes, never raises.

        ``None`` when no complete listing has been seen and the tool has no observed hash.
        """
        try:
            if not isinstance(tool_name, str):
                return None
            digest = self._current.get(tool_name)
            pin = self._pins.get(tool_name)
            if digest is not None:
                if pin is None:
                    status = c.PIN_STATUS_UNPINNED
                elif pin == digest:
                    status = c.PIN_STATUS_MATCH
                else:
                    status = c.PIN_STATUS_MISMATCH
                return CallView(status, digest, pin, False)
            if not self._listed:
                return None
            return CallView(c.PIN_STATUS_UNKNOWN_TOOL, None, pin, pin is None)
        except Exception:
            return None

    def consume_call(self, tool_name: Any, failure_kind: str | None) -> RugPull | None:
        """ADR 035: spend the arm of a tool on its first call after a change; return the rug-pull finding or ``None``.

        ``failure_kind`` is ``"validation"``, ``"unknown_name"`` or ``None`` (success, and every other failure).
        """
        try:
            if not isinstance(tool_name, str):
                return None
            entry = self._tools.get(tool_name)
            if entry is None or not entry.armed:
                return None
            entry.armed = False
            if failure_kind is None:
                return None
            return RugPull(
                tool_name,
                self._pins.get(tool_name, entry.first),
                self._current.get(tool_name, entry.last),
                self._pin_age(tool_name),
                failure_kind,
            )
        except Exception:
            return None

    def observe(self, tools: Any, complete: bool) -> Observation:
        """Observe one ``tools/list`` response. Never raises."""
        out = Observation()
        try:
            listing = list(tools) if isinstance(tools, (list, tuple)) else []
            seen_now: dict[str, None] = {}
            for tool in listing[: c.MAX_TRACKED_TOOLS]:
                try:
                    name = _name_of(tool)
                except Exception:
                    continue
                if not isinstance(name, str) or name == "":
                    continue
                digest = compute_tool_definition_hash(tool)
                if digest is None:
                    continue
                seen_now[name] = None
                self._current[name] = digest

                entry = self._tools.get(name)
                if entry is None:
                    if len(self._tools) >= c.MAX_TRACKED_TOOLS:
                        continue
                    entry = _Entry(digest, digest)
                    self._tools[name] = entry

                violated = False
                if digest != entry.first:
                    if digest != entry.reported_changed:
                        out.findings.append(Finding("changed", name, old_hash=entry.first, new_hash=digest))
                        entry.reported_changed = digest
                        violated = True
                else:
                    entry.reported_changed = None

                pin = self._pins.get(name)
                if pin is not None:
                    if digest != pin:
                        if digest != entry.reported_pin:
                            out.findings.append(
                                Finding(
                                    "pin_mismatch",
                                    name,
                                    expected=pin,
                                    actual=digest,
                                    pin_age_ms=self._pin_age(name),
                                )
                            )
                            entry.reported_pin = digest
                            violated = True
                    else:
                        entry.reported_pin = None
                if violated:
                    out.violation_tools.append(name)
                    entry.armed = True
                elif digest == entry.first and (pin is None or digest == pin):
                    entry.armed = False

                # Not in the previous complete listing (new, or back after being absent): added.
                if complete and self._present is not None and name not in self._present:
                    out.findings.append(Finding("added", name, new_hash=digest))
                entry.last = digest

            if complete:
                self._listed = True
                if self._present is not None:
                    for name in self._present:
                        if name not in seen_now:
                            known = self._tools.get(name)
                            out.findings.append(
                                Finding("removed", name, old_hash=known.last if known is not None else None)
                            )
                            self._current.pop(name, None)
                self._present = seen_now

            if not self._snapshot_taken and complete and self._current:
                self._snapshot_taken = True
                out.first_snapshot = self.get_hashes()
        except Exception:
            pass  # never raise into tools/list
        return out

    def get_hashes(self) -> dict[str, str]:
        """The current ``{tool name: hash}`` map from the latest observations."""
        return dict(self._current)


# --------------------------------------------------------------------------------------------------------------
# OpenTelemetry glue
# --------------------------------------------------------------------------------------------------------------


def format_pins_snippet(hashes: Mapping[str, str], now_ms: Callable[[], float] | None = None) -> str:
    """The dev-mode pins file (``setup_sdk=True``) printed once to stderr (never stdout: stdio transports use it).

    A version 1 pins document (docs/security/pins-format.md) with ``pinnedAt``, ready to save and load with
    ``tool_integrity={"enabled": True, "pins_file": "./tool-pins.json"}``.
    """
    moment = datetime.fromtimestamp(
        (now_ms() if now_ms is not None else time.time() * 1000.0) / 1000.0, tz=timezone.utc
    )
    pinned_at = moment.strftime("%Y-%m-%dT%H:%M:%S.") + f"{moment.microsecond // 1000:03d}Z"
    pins = {name: {"hash": hashes[name], "pinnedAt": pinned_at} for name in sorted(hashes, key=to_u16)}
    return (
        "[opentel-mcp] tool_integrity: current tool definition hashes. Save this as a pins file and pass its path as\n"
        '  tool_integrity={"enabled": True, "pins_file": "./tool-pins.json"}\n'
        + json.dumps({"version": 1, "pins": pins}, indent=2, ensure_ascii=False)
        + "\n"
    )


class ToolIntegrityObserver:
    """Per instrumented server: the tracker plus emission. ``observe`` never raises."""

    def __init__(
        self,
        config: ToolIntegrityConfig,
        record_violation: Callable[[str], None] | None,
        *,
        print_pins: bool,
        identity: Mapping[str, str] | None = None,
    ) -> None:
        self.tracker = ToolIntegrityTracker(config.pins, config.pin_meta)
        self.identity: dict[str, str] = dict(identity or {})
        self._record_violation = record_violation
        self._print_pins = print_pins

    def observe(self, tools: Any, complete: bool, span: Span) -> None:
        try:
            observation = self.tracker.observe(tools, complete)
            self._emit(observation, span)
            if self._print_pins and observation.first_snapshot:
                with contextlib.suppress(Exception):
                    sys.stderr.write(format_pins_snippet(observation.first_snapshot))
        except Exception as exc:
            with contextlib.suppress(Exception):
                logger.debug(
                    "opentel-mcp: tool integrity check failed, skipping mcp.tool.integrity.* telemetry for this "
                    "tools/list call (%s).",
                    type(exc).__name__,
                )

    def _emit(self, observation: Observation, span: Span) -> None:
        if self._record_violation is not None:
            for tool in observation.violation_tools:
                with contextlib.suppress(Exception):
                    self._record_violation(tool)
        try:
            if not span.is_recording():
                return
        except Exception:
            return
        for f in observation.findings:
            try:
                attrs: dict[str, Any] = {c.ATTR_GEN_AI_TOOL_NAME: f.tool, **self.identity}
                if f.kind == "changed":
                    name = c.EVENT_INTEGRITY_CHANGED
                    attrs[c.ATTR_INTEGRITY_OLD_HASH] = str(f.old_hash)
                    attrs[c.ATTR_INTEGRITY_NEW_HASH] = str(f.new_hash)
                elif f.kind == "pin_mismatch":
                    name = c.EVENT_INTEGRITY_PIN_MISMATCH
                    attrs[c.ATTR_INTEGRITY_EXPECTED_HASH] = str(f.expected)
                    attrs[c.ATTR_INTEGRITY_ACTUAL_HASH] = str(f.actual)
                    attrs[c.ATTR_INTEGRITY_SEVERITY] = c.INTEGRITY_SEVERITY_HIGH
                    if f.pin_age_ms is not None:
                        attrs[c.ATTR_TOOL_PIN_AGE_MS] = f.pin_age_ms
                elif f.kind == "added":
                    name = c.EVENT_INTEGRITY_ADDED
                    attrs[c.ATTR_INTEGRITY_NEW_HASH] = str(f.new_hash)
                else:
                    name = c.EVENT_INTEGRITY_REMOVED
                    if f.old_hash:
                        attrs[c.ATTR_INTEGRITY_OLD_HASH] = f.old_hash
                span.add_event(name, attrs)
            except Exception:
                continue

    # -- ADR 035: call-time evidence on the tools/call span ----------------------------------------------------

    def annotate_call(
        self, span: Span, tool_name: str, view: CallView | None, name_hash: str | None = None
    ) -> None:
        """Hash and pin status on every ``tools/call`` span; ``unknown_name`` event for a name in neither list. Never raises."""
        try:
            if view is None or not span.is_recording():
                return
            if view.definition_hash:
                span.set_attribute(c.ATTR_TOOL_DEFINITION_HASH, view.definition_hash)
            span.set_attribute(c.ATTR_TOOL_PIN_STATUS, view.pin_status)
            if view.unknown_name:
                attrs: dict[str, Any] = {c.ATTR_GEN_AI_TOOL_NAME: tool_name}
                if name_hash:
                    attrs[c.ATTR_TOOL_NAME_HASH] = name_hash
                span.add_event(c.EVENT_INTEGRITY_UNKNOWN_NAME, {**attrs, **self.identity})
        except Exception:
            return

    def record_call_error(self, span: Span, tool_name: str, view: CallView | None) -> None:
        """The join keys of a failed call: ``mcp.tool.call.error`` with the pinned and observed hashes. Never raises."""
        try:
            if view is None or not span.is_recording() or (not view.definition_hash and not view.pinned_hash):
                return
            attrs: dict[str, Any] = {c.ATTR_GEN_AI_TOOL_NAME: tool_name, **self.identity}
            if view.pinned_hash:
                attrs[c.ATTR_TOOL_PINNED_HASH] = view.pinned_hash
            if view.definition_hash:
                attrs[c.ATTR_TOOL_OBSERVED_HASH] = view.definition_hash
            span.add_event(c.EVENT_TOOL_CALL_ERROR, attrs)
        except Exception:
            return

    def record_rug_pull(self, span: Span, finding: RugPull) -> None:
        """The composite ``mcp.tool.integrity.suspected_rug_pull`` event. Never raises."""
        try:
            if not span.is_recording():
                return
            attrs: dict[str, Any] = {
                c.ATTR_GEN_AI_TOOL_NAME: finding.tool,
                c.ATTR_TOOL_PINNED_HASH: finding.pinned_hash,
                c.ATTR_TOOL_OBSERVED_HASH: finding.observed_hash,
                c.ATTR_INTEGRITY_ERROR_CATEGORY: finding.error_category,
                c.ATTR_INTEGRITY_SEVERITY: c.INTEGRITY_SEVERITY_HIGH,
                **self.identity,
            }
            if finding.pin_age_ms is not None:
                attrs[c.ATTR_TOOL_PIN_AGE_MS] = finding.pin_age_ms
            span.add_event(c.EVENT_INTEGRITY_SUSPECTED_RUG_PULL, attrs)
        except Exception:
            return

    def after_call(
        self,
        span: Span,
        tool_name: str | None,
        view: CallView | None,
        *,
        failed: bool,
        category: str,
        channel: str | None,
        auth_shaped: bool,
    ) -> None:
        """After a ``tools/call`` finishes: join a failure to the evidence and decide on the rug-pull composite."""
        try:
            if not isinstance(tool_name, str):
                return
            if failed:
                self.record_call_error(span, tool_name, view)
            kind = integrity_failure_kind(category, channel, auth_shaped) if failed else None
            finding = self.tracker.consume_call(tool_name, kind)
            if finding is not None:
                self.record_rug_pull(span, finding)
        except Exception:
            return
