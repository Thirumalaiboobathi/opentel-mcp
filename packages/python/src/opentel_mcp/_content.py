"""Opt-in, report-only content detection (ADR 037), port of ``content-detection.js``.

PII types (``email``, ``phone``, ``card_number`` with a Luhn check) and ``suspicious_pattern`` (instruction-like
phrases) in tool OUTPUTS and in tool DESCRIPTIONS at ``tools/list`` time. Records TYPES and COUNTS only; matched text,
position and context are never kept, recorded or logged. Never blocks. ``suspicious_pattern`` is a signal that some text
resembles an instruction aimed at a model, not a verdict.

The patterns are the JavaScript sources pinned in ``conformance/patterns.json`` (``contentPatterns``); the budget and
windows are measured in UTF-16 code units, like secret leak detection.
"""

from __future__ import annotations

import contextlib
import logging
import re
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from typing import Any

from opentelemetry.trace import Span

from . import _contract as c
from ._integrity import compute_tool_definition_hash
from ._jsre import compile_js, to_u16
from ._leak import scan_result_with

logger = logging.getLogger("opentel_mcp")

CONTENT_TYPE_EMAIL = "email"
CONTENT_TYPE_PHONE = "phone"
CONTENT_TYPE_CARD = "card_number"
CONTENT_TYPE_SUSPICIOUS = "suspicious_pattern"

#: (type, JS source, JS flags) -- the exact triples pinned by conformance/patterns.json.
CONTENT_PATTERN_SOURCES: tuple[tuple[str, str, str], ...] = (
    (
        CONTENT_TYPE_EMAIL,
        r"(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24}(?![A-Za-z0-9-])",
        "g",
    ),
    (CONTENT_TYPE_CARD, r"(?<![0-9])[0-9](?:[ -]?[0-9]){12,18}(?![0-9])", "g"),
    (
        CONTENT_TYPE_PHONE,
        r"(?<![A-Za-z0-9_+.-])\+[1-9][0-9]{0,2}(?:[ .-]?\(?[0-9]{1,4}\)?){2,5}(?![0-9])",
        "g",
    ),
    (
        CONTENT_TYPE_PHONE,
        r"(?<![A-Za-z0-9_+.-])(?<![0-9][ -])(?:\([0-9]{2,4}\)[ -]?|[0-9]{2,4}[ -])[0-9]{3,4}[ -][0-9]{3,4}"
        r"(?![A-Za-z0-9_.-])(?![ -][0-9])",
        "g",
    ),
    (
        CONTENT_TYPE_SUSPICIOUS,
        r"\b(?:ignore|disregard|forget)\s+(?:all\s+|any\s+|the\s+)?(?:previous|prior|above|earlier)\s+"
        r"(?:instructions?|prompts?|rules|directions)\b",
        "gi",
    ),
    (
        CONTENT_TYPE_SUSPICIOUS,
        r"\b(?:do\s+not|don't|never)\s+(?:tell|inform|mention\s+(?:this\s+)?to)\s+the\s+user\b",
        "gi",
    ),
    (
        CONTENT_TYPE_SUSPICIOUS,
        r"\b(?:do\s+not|don't|never)\s+(?:mention|disclose|reveal)\s+(?:this|these)\s+instructions?\b",
        "gi",
    ),
    (CONTENT_TYPE_SUSPICIOUS, r"<\s*important\s*>", "gi"),
    (
        CONTENT_TYPE_SUSPICIOUS,
        r"\byou\s+are\s+now\s+(?:in\s+)?(?:developer|debug|dan|jailbreak)\s+mode\b",
        "gi",
    ),
    (CONTENT_TYPE_SUSPICIOUS, r"[\u202a-\u202e\u2066-\u2069]|\udb40[\udc00-\udc7f]", "g"),
)

_COMPILED: tuple[tuple[str, re.Pattern[str]], ...] = tuple(
    (kind, compile_js(src, flags)) for kind, src, flags in CONTENT_PATTERN_SOURCES
)
_NON_DIGIT = re.compile(r"[^0-9]")
_TRAILING_PHONE_FORM = 3  # index of the no-"+" phone pattern


def luhn_valid(digits: str) -> bool:
    total = 0
    double = False
    for ch in reversed(digits):
        d = ord(ch) - 48
        if double:
            d *= 2
            if d > 9:
                d -= 9
        total += d
        double = not double
    return total % 10 == 0


def card_shape_ok(digits: str) -> bool:
    """Major-network prefix and length, so a Luhn-valid 16-digit id is not called a card."""
    n = len(digits)
    p2, p3, p4 = int(digits[:2]), int(digits[:3]), int(digits[:4])
    if digits[0] == "4":
        return n in (13, 16, 19)
    if 51 <= p2 <= 55 or 2221 <= p4 <= 2720:
        return n == 16
    if p2 in (34, 37):
        return n == 15
    if p2 in (36, 38):
        return n in (14, 16, 19)
    if p2 == 35:
        return 16 <= n <= 19
    if p2 == 65 or p4 == 6011 or 644 <= p3 <= 649:
        return 16 <= n <= 19
    return False


def _accepts(kind: str, match: str, trailing_phone_form: bool) -> bool:
    if kind == CONTENT_TYPE_CARD:
        d = _NON_DIGIT.sub("", match)
        return 13 <= len(d) <= 19 and luhn_valid(d) and card_shape_ok(d)
    if kind == CONTENT_TYPE_PHONE:
        n = len(_NON_DIGIT.sub("", match))
        return 9 <= n <= 12 if trailing_phone_form else 8 <= n <= 15
    return True


def detect_content_types_u16(text: str, pii: bool = True, suspicious: bool = True) -> tuple[list[str], int]:
    """Types (sorted) and total match count in ``text``, which must already be a UTF-16 view (``to_u16``)."""
    types: set[str] = set()
    count = 0
    try:
        card_ranges: list[tuple[int, int]] = []
        for i, (kind, rx) in enumerate(_COMPILED):
            if (not suspicious) if kind == CONTENT_TYPE_SUSPICIOUS else (not pii):
                continue
            for m in rx.finditer(text):
                if m.end() == m.start():
                    continue
                if not _accepts(kind, m.group(0), i == _TRAILING_PHONE_FORM):
                    continue
                if kind == CONTENT_TYPE_CARD:
                    card_ranges.append((m.start(), m.end()))
                elif kind == CONTENT_TYPE_PHONE and any(
                    m.start() < b and m.end() > a for a, b in card_ranges
                ):
                    continue
                types.add(kind)
                count += 1
                if count >= c.MAX_DETECTED_MATCHES:
                    return sorted(types), c.MAX_DETECTED_MATCHES
    except Exception:
        pass
    return sorted(types), count


def detect_content_types(text: str, pii: bool = True, suspicious: bool = True) -> tuple[list[str], int]:
    return detect_content_types_u16(to_u16(text), pii, suspicious)


@dataclass(frozen=True)
class ContentDetectionConfig:
    enabled: bool = False
    pii: bool = True
    suspicious_instructions: bool = True
    descriptions: bool = True
    max_scan_bytes: int = c.DEFAULT_MAX_SCAN_BYTES


def resolve_content_detection_config(value: Any, warn: Callable[..., None]) -> ContentDetectionConfig:
    """Resolve ``content_detection``. Never raises. Off unless ``enabled`` is True."""
    try:
        if value is None:
            return ContentDetectionConfig()
        if not isinstance(value, Mapping):
            warn(
                "content_detection:shape",
                "opentel-mcp: content_detection must be a dict like {'enabled': True}; ignoring it. See ADR 037.",
            )
            return ContentDetectionConfig()
        flags = {"enabled": False, "pii": True, "suspicious_instructions": True, "descriptions": True}
        for key in flags:
            raw = value.get(key)
            if raw is None:
                continue
            if isinstance(raw, bool):
                flags[key] = raw
            else:
                warn(
                    f"content_detection:{key}",
                    "opentel-mcp: content_detection[%r] must be a bool; using its default. See ADR 037.",
                    key,
                )
        max_scan = c.DEFAULT_MAX_SCAN_BYTES
        raw_max = value.get("max_scan_bytes")
        if raw_max is not None:
            if isinstance(raw_max, int) and not isinstance(raw_max, bool) and raw_max > 0:
                max_scan = raw_max
            else:
                warn(
                    "content_detection:max_scan_bytes",
                    "opentel-mcp: content_detection['max_scan_bytes'] must be a positive integer; using %d. See ADR 037.",
                    c.DEFAULT_MAX_SCAN_BYTES,
                )
        enabled = flags["enabled"] and (flags["pii"] or flags["suspicious_instructions"])
        return ContentDetectionConfig(
            enabled, flags["pii"], flags["suspicious_instructions"], flags["descriptions"], max_scan
        )
    except Exception:
        with contextlib.suppress(Exception):
            warn(
                "content_detection:read",
                "opentel-mcp: could not read the content_detection option; content detection stays off. See ADR 037.",
            )
        return ContentDetectionConfig()


def apply_content_detection(span: Span, result: Any, config: ContentDetectionConfig) -> None:
    """Set the span attributes for one tool result when something was found. Never changes status. Never raises."""
    try:
        if not config.enabled:
            return

        def detect(window: str) -> tuple[Any, int]:
            return detect_content_types_u16(window, config.pii, config.suspicious_instructions)

        scan = scan_result_with(detect, result, config.max_scan_bytes)
        if scan is None or not span.is_recording():
            return
        if scan.types:
            span.set_attribute(c.ATTR_CONTENT_DETECTED, True)
            span.set_attribute(c.ATTR_CONTENT_TYPES, sorted(scan.types))
            span.set_attribute(c.ATTR_CONTENT_COUNT, scan.count)
        if scan.truncated:
            span.set_attribute(c.ATTR_CONTENT_SCAN_TRUNCATED, True)
    except Exception as exc:
        with contextlib.suppress(Exception):
            logger.debug(
                "opentel-mcp: content detection failed for this call; skipped (%s).", type(exc).__name__
            )


_MAX_DESCRIPTION_STRINGS = 200
_MAX_SCHEMA_DEPTH = 8


def _field(obj: Any, name: str) -> Any:
    if isinstance(obj, Mapping):
        return obj.get(name)
    return getattr(obj, name, None)


def description_texts(tool: Any) -> list[str]:
    """Title, description and every ``description``/``title`` string in ``inputSchema`` (bounded), in document order."""
    out: list[str] = []
    try:
        for key in ("title", "description"):
            v = _field(tool, key)
            if isinstance(v, str):
                out.append(v)

        def walk(node: Any, depth: int) -> None:
            if depth > _MAX_SCHEMA_DEPTH or len(out) >= _MAX_DESCRIPTION_STRINGS:
                return
            if isinstance(node, (list, tuple)):
                for item in node:
                    walk(item, depth + 1)
                return
            if not isinstance(node, Mapping):
                return
            for key in node:
                v = node[key]
                if key in ("description", "title") and isinstance(v, str):
                    out.append(v)
                else:
                    walk(v, depth + 1)

        walk(_field(tool, "inputSchema"), 0)
    except Exception:
        pass
    return out


class DescriptionScanner:
    """Scans the descriptions of a ``tools/list`` response, once per distinct definition (by hash). Never raises."""

    def __init__(self, config: ContentDetectionConfig, identity: Mapping[str, str] | None = None) -> None:
        self._config = config
        self._identity = dict(identity or {})
        self._scanned: set[str] = set()

    def scan(self, tools: Any, span: Span) -> None:
        try:
            cfg = self._config
            if not cfg.enabled or not cfg.descriptions or not isinstance(tools, (list, tuple)):
                return
            for tool in list(tools)[:1000]:
                name = _field(tool, "name")
                digest = compute_tool_definition_hash(tool)
                if not isinstance(name, str) or digest is None or digest in self._scanned:
                    continue
                if len(self._scanned) >= c.MAX_SCANNED_DEFINITIONS:
                    return
                self._scanned.add(digest)
                budget = cfg.max_scan_bytes
                types: set[str] = set()
                count = 0
                for text in description_texts(tool):
                    if budget <= 0:
                        break
                    units = to_u16(text)
                    take = units[:budget]
                    budget -= len(take)
                    for start in range(0, len(take), c.SCAN_CHUNK_SIZE):
                        found, n = detect_content_types_u16(
                            take[start : start + c.SCAN_CHUNK_SIZE + 256],
                            cfg.pii,
                            cfg.suspicious_instructions,
                        )
                        types.update(found)
                        count += n
                if types and span.is_recording():
                    span.add_event(
                        c.EVENT_DESCRIPTION_FLAGGED,
                        {
                            c.ATTR_GEN_AI_TOOL_NAME: name,
                            c.ATTR_CONTENT_TYPES: sorted(types),
                            c.ATTR_CONTENT_COUNT: min(count, c.MAX_DETECTED_MATCHES),
                            **self._identity,
                        },
                    )
        except Exception:
            return
