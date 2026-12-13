"""Untrusted tool names (ADR 039). Mirrors ``packages/core/src/tool-name.js`` exactly.

The tool name on a ``tools/call`` request is client-controlled. A name the server never listed becomes the fixed
placeholder in the span name, metric labels and every event except ``mcp.tool.integrity.unknown_name``; the
``gen_ai.tool.name`` span attribute and that event carry a sanitized value (control and invisible-format characters
removed, at most 64 UTF-16 code units) plus ``mcp.tool.name_hash`` (SHA-256 prefix of the exact name).
"""

from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass
from typing import Any, Final

from . import _contract as c
from ._jsre import from_u16, to_u16

PRELISTING_NAME_PATTERN: Final = "^[A-Za-z0-9._:/@-]{1,128}$"
STRIP_PATTERN: Final = "[\\u0000-\\u001f\\u007f-\\u009f\\u00ad\\u200b-\\u200f\\u2028-\\u202e\\u2060-\\u2064\\u2066-\\u206f\\ufeff]"
_PRELISTING_RE = re.compile(r"[A-Za-z0-9._:/@-]{1,128}")
_STRIP_RE = re.compile("[\u0000-\u001f\u007f-\u009f­​-‏ -‮⁠-⁤⁦-⁯﻿]")
_LONE_SURROGATE = re.compile("[\ud800-\udfff]")


def sanitize_tool_name(raw: str) -> str:
    u = _STRIP_RE.sub("", to_u16(raw))
    if len(u) > c.MAX_TOOL_NAME_ATTR_LENGTH:
        u = u[: c.MAX_TOOL_NAME_ATTR_LENGTH]
        if "\ud800" <= u[-1] <= "\udbff":
            u = u[:-1]  # never leave half a surrogate pair
    return from_u16(u)


def tool_name_hash(raw: str) -> str:
    data = _LONE_SURROGATE.sub("�", raw).encode("utf-8")
    return hashlib.sha256(data).hexdigest()[: c.TOOL_NAME_HASH_LENGTH]


@dataclass(frozen=True)
class NameIdentity:
    name: Any
    known: bool
    attr_name: str | None = None
    name_hash: str | None = None


class ToolNameRegistry:
    def __init__(self) -> None:
        self._listed: set[str] = set()
        self._prelisting: set[str] = set()

    def observe_listing(self, tools: Any) -> None:
        try:
            if not isinstance(tools, (list, tuple)):
                return
            for t in tools:
                n = t.get("name") if isinstance(t, dict) else getattr(t, "name", None)
                if isinstance(n, str) and n and len(self._listed) < c.MAX_KNOWN_TOOL_NAMES:
                    self._listed.add(n)
        except Exception:
            return

    def resolve(self, raw: Any) -> NameIdentity:
        if not isinstance(raw, str) or raw == "":
            return NameIdentity(raw, True)
        if raw in self._listed:
            return NameIdentity(raw, True)
        if not self._listed:
            if raw in self._prelisting:
                return NameIdentity(raw, True)
            if len(self._prelisting) < c.MAX_PRELISTING_NAMES and _PRELISTING_RE.fullmatch(raw):
                self._prelisting.add(raw)
                return NameIdentity(raw, True)
        return NameIdentity(c.UNKNOWN_TOOL_NAME, False, sanitize_tool_name(raw), tool_name_hash(raw))
