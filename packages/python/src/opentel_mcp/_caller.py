"""Opt-in caller identity on sensitive-tool audit events (ADR 036), port of ``caller-identity.js``.

The only thing ever recorded is ``mcp.caller.id_hash``: lowercase hex SHA-256 of ``salt + ":" + subject``, both UTF-8.
The token, the raw subject and every other claim stay in memory for the duration of the call and are never stored,
exported or logged. A hash is a pseudonym: anyone who holds the salt can confirm a guess.
"""

from __future__ import annotations

import base64
import contextlib
import hashlib
import json
import logging
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from typing import Any

from . import _contract as c
from ._jsre import replace_lone_surrogates, utf16_len

logger = logging.getLogger("opentel_mcp")


@dataclass(frozen=True)
class CallerIdentityConfig:
    enabled: bool = False
    salt: str = ""
    #: ``"jwt-sub"`` | ``"client-id"`` | a callable taking the auth info dict and returning the subject.
    source: Any = "jwt-sub"


def resolve_caller_identity_config(value: Any, warn: Callable[..., None]) -> CallerIdentityConfig:
    """Resolve ``caller_identity``. Never raises. Enabling without a salt is refused with one warning."""
    try:
        if value is None:
            return CallerIdentityConfig()
        if not isinstance(value, Mapping):
            warn(
                "caller_identity:shape",
                "opentel-mcp: caller_identity must be a dict like {'enabled': True, 'salt': '...'}; ignoring it. "
                "See ADR 036.",
            )
            return CallerIdentityConfig()
        enabled = value.get("enabled")
        if enabled is not True:
            if enabled is not None and enabled is not False:
                warn(
                    "caller_identity:enabled",
                    "opentel-mcp: caller_identity['enabled'] must be a bool; caller identity stays off. See ADR 036.",
                )
            return CallerIdentityConfig()
        salt = value.get("salt")
        if not isinstance(salt, str) or salt == "":
            warn(
                "caller_identity:salt",
                "opentel-mcp: caller_identity['enabled'] requires a non-empty caller_identity['salt']; caller "
                "identity stays off. See ADR 036.",
            )
            return CallerIdentityConfig()
        source = value.get("source")
        if source is not None and source not in ("jwt-sub", "client-id") and not callable(source):
            warn(
                "caller_identity:source",
                "opentel-mcp: caller_identity['source'] must be 'jwt-sub', 'client-id' or a callable; using 'jwt-sub'. "
                "See ADR 036.",
            )
        return CallerIdentityConfig(
            True, salt, source if source == "client-id" or callable(source) else "jwt-sub"
        )
    except Exception:
        with contextlib.suppress(Exception):
            warn(
                "caller_identity:read",
                "opentel-mcp: could not read the caller_identity option; caller identity stays off. See ADR 036.",
            )
        return CallerIdentityConfig()


def hash_caller_id(salt: str, subject: str) -> str:
    """``sha256(salt + ":" + subject)`` as lowercase hex (UTF-8; lone surrogates become U+FFFD, as in JS)."""
    return hashlib.sha256(replace_lone_surrogates(f"{salt}:{subject}").encode("utf-8")).hexdigest()


def jwt_subject(token: Any) -> str | None:
    """The ``sub`` claim of a JWT, decoded WITHOUT verification (the host's auth layer owns that)."""
    try:
        if not isinstance(token, str) or utf16_len(token) > c.MAX_TOKEN_LENGTH:
            return None
        parts = token.split(".")
        if len(parts) != 3:
            return None
        body = parts[1].replace("-", "+").replace("_", "/").rstrip("=")
        payload = json.loads(base64.b64decode(body + "=" * (-len(body) % 4)).decode("utf-8"))
        sub = payload.get("sub") if isinstance(payload, dict) else None
        return sub if isinstance(sub, str) else None
    except Exception:
        return None


def _get(info: Any, key: str) -> Any:
    if isinstance(info, Mapping):
        return info.get(key)
    return getattr(info, key, None)


def caller_attributes(config: CallerIdentityConfig | None, auth_info: Any) -> dict[str, str]:
    """The caller attribute for one call, or ``{}``. Never raises; the subject never leaves this function.

    ``auth_info`` is a mapping (or object) with ``token``, ``clientId`` and ``extra``.
    """
    try:
        if config is None or not config.enabled:
            return {}
        subject: Any
        if callable(config.source):
            subject = config.source(auth_info)
        elif config.source == "client-id":
            subject = _get(auth_info, "clientId")
        else:
            extra = _get(auth_info, "extra")
            fallback = _get(extra, "sub") if extra is not None else None
            subject = jwt_subject(_get(auth_info, "token"))
            if subject is None:
                subject = fallback
        if not isinstance(subject, str) or subject == "" or utf16_len(subject) > c.MAX_SUBJECT_LENGTH:
            return {}
        return {c.ATTR_CALLER_ID_HASH: hash_caller_id(config.salt, subject)}
    except Exception:
        return {}


def auth_info_from_sdk() -> dict[str, Any] | None:
    """The authenticated caller of the current request from the ``mcp`` SDK's auth context, when there is one."""
    try:
        from mcp.server.auth.middleware.auth_context import get_access_token

        token = get_access_token()
        if token is None:
            return None
        return {
            "token": getattr(token, "token", None),
            "clientId": getattr(token, "client_id", None),
            "extra": None,
        }
    except Exception:
        return None
