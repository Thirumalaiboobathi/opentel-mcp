"""``service.version`` and ``service.instance.id`` for integrity events (ADR 035), port of ``tool-integrity/identity.js``.

Source: the resource of the active ``TracerProvider`` (the SDK exposes it as ``provider.resource``), else the standard
environment variables. Values are copied as-is; nothing else from the resource is read.
"""

from __future__ import annotations

import os
from collections.abc import Mapping
from typing import Any
from urllib.parse import unquote

from . import _contract as c

_MAX_VALUE_LENGTH = 128


def _parse_resource_env(raw: str | None) -> dict[str, str]:
    out: dict[str, str] = {}
    if not isinstance(raw, str):
        return out
    for pair in raw.split(","):
        eq = pair.find("=")
        if eq <= 0:
            continue
        key = pair[:eq].strip()
        if key not in c.IDENTITY_ATTRIBUTES:
            continue
        value = unquote(pair[eq + 1 :].strip(), errors="strict") if "%" in pair else pair[eq + 1 :].strip()
        if value:
            out[key] = value
    return out


def resolve_identity_attributes(
    resource_attributes: Mapping[str, Any] | None = None, env: Mapping[str, str] | None = None
) -> dict[str, str]:
    """The identity attributes that have a value. Never raises."""
    out: dict[str, str] = {}
    try:
        environ = os.environ if env is None else env
        from_env = _parse_resource_env(environ.get("OTEL_RESOURCE_ATTRIBUTES"))
        if not from_env.get(c.ATTR_SERVICE_VERSION) and environ.get("OTEL_SERVICE_VERSION"):
            from_env[c.ATTR_SERVICE_VERSION] = str(environ["OTEL_SERVICE_VERSION"])
        for key in c.IDENTITY_ATTRIBUTES:
            from_resource = resource_attributes.get(key) if resource_attributes is not None else None
            value = from_resource if isinstance(from_resource, str) and from_resource else from_env.get(key)
            if value:
                out[key] = str(value)[:_MAX_VALUE_LENGTH]
    except Exception:
        return out
    return out


def identity_from_provider(provider: Any, env: Mapping[str, str] | None = None) -> dict[str, str]:
    """Identity from ``provider.resource`` when the SDK provider has one, else from the environment."""
    attributes: Mapping[str, Any] | None = None
    try:
        resource = getattr(provider, "resource", None)
        raw = getattr(resource, "attributes", None)
        attributes = raw if isinstance(raw, Mapping) else None
    except Exception:
        attributes = None
    return resolve_identity_attributes(attributes, env)
