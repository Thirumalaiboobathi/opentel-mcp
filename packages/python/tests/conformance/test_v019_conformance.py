"""Shared v0.19 fixtures (contract version 3) against the Python port: ADRs 035 (call-time integrity), 036 (caller
hash), 037 (content detection). Python must produce the same views, events, hashes and types as core."""

from __future__ import annotations

from typing import Any

import pytest

from opentel_mcp._caller import CallerIdentityConfig, caller_attributes, hash_caller_id, jwt_subject
from opentel_mcp._classify import is_auth_shaped
from opentel_mcp._content import (
    DescriptionScanner,
    description_texts,
    detect_content_types,
    resolve_content_detection_config,
)
from opentel_mcp._integrity import (
    Finding,
    ToolIntegrityTracker,
    integrity_failure_kind,
    resolve_tool_integrity_config,
)
from opentel_mcp._jsre import to_u16
from opentel_mcp._leak import scan_result_with
from tests.conftest import py_cases

CALL_TIME = py_cases("cases/call-time.json")
KINDS = py_cases("cases/failure-kind.json")
CALLERS = py_cases("cases/caller-hash.json")
CONTENT = py_cases("cases/content-types.json")
SCANS = py_cases("cases/content-scan.json")
DESCRIPTIONS = py_cases("cases/description-scan.json")


def _id(case: dict[str, Any]) -> str:
    return str(case["id"])[:48]  # short ids: Windows-safe node ids and cache keys


def _no_warn(*_a: Any, **_k: Any) -> None:
    return None


def test_suites_are_nontrivial() -> None:
    assert len(CALL_TIME) > 30
    assert len(KINDS) > 60
    assert len(CALLERS) > 25
    assert len(CONTENT) > 60


def _finding(f: Finding) -> dict[str, Any]:
    out: dict[str, Any] = {"kind": f.kind, "tool": f.tool}
    for key, value in (
        ("oldHash", f.old_hash),
        ("newHash", f.new_hash),
        ("expected", f.expected),
        ("actual", f.actual),
        ("pinAgeMs", f.pin_age_ms),
    ):
        if value is not None:
            out[key] = value
    return out


@pytest.mark.parametrize("case", CALL_TIME, ids=_id)
def test_call_time_sequences(case: dict[str, Any]) -> None:
    inp = case["input"]
    cfg = resolve_tool_integrity_config({"enabled": True, "pins": inp["pins"]}, _no_warn)
    now = inp["nowMs"]
    tracker = ToolIntegrityTracker(cfg.pins, cfg.pin_meta, now_ms=lambda: now)
    steps: list[dict[str, Any]] = []
    for step in inp["steps"]:
        if step["op"] == "list":
            obs = tracker.observe(step["tools"], step["complete"])
            steps.append(
                {"findings": [_finding(f) for f in obs.findings], "violationTools": obs.violation_tools}
            )
            continue
        view = tracker.lookup(step["tool"])
        failure = step.get("failure")
        kind = (
            integrity_failure_kind(failure["category"], failure["channel"], failure.get("authShaped") is True)
            if failure
            else None
        )
        rug = tracker.consume_call(step["tool"], kind)
        view_json: dict[str, Any] | None = None
        if view is not None:
            view_json = {"pinStatus": view.pin_status, "unknownName": view.unknown_name}
            if view.definition_hash is not None:
                view_json["definitionHash"] = view.definition_hash
            if view.pinned_hash is not None:
                view_json["pinnedHash"] = view.pinned_hash
        rug_json: dict[str, Any] | None = None
        if rug is not None:
            rug_json = {
                "tool": rug.tool,
                "pinnedHash": rug.pinned_hash,
                "observedHash": rug.observed_hash,
                "errorCategory": rug.error_category,
            }
            if rug.pin_age_ms is not None:
                rug_json["pinAgeMs"] = rug.pin_age_ms
        steps.append({"view": view_json, "rugPull": rug_json})
    assert {"pinCount": len(cfg.pins), "steps": steps} == case["expect"]


@pytest.mark.parametrize("case", KINDS, ids=_id)
def test_failure_kind(case: dict[str, Any]) -> None:
    inp = case["input"]
    shaped = is_auth_shaped(inp.get("error") or {"message": inp["message"]})
    assert {
        "authShaped": shaped,
        "kind": integrity_failure_kind(inp["category"], inp["channel"], shaped),
    } == case["expect"]


@pytest.mark.parametrize("case", CALLERS, ids=_id)
def test_caller_hash(case: dict[str, Any]) -> None:
    inp = case["input"]
    if inp["kind"] == "hash":
        assert {"hash": hash_caller_id(inp["salt"], inp["subject"])} == case["expect"]
    elif inp["kind"] == "jwt":
        assert {"subject": jwt_subject(inp["token"])} == case["expect"]
    else:
        cfg = inp["config"]
        enabled = cfg.get("enabled") is True and bool(cfg.get("salt"))
        config = CallerIdentityConfig(enabled, cfg.get("salt", ""), cfg.get("source", "jwt-sub"))
        assert {"attributes": caller_attributes(config, inp["authInfo"])} == case["expect"]


@pytest.mark.parametrize("case", CONTENT, ids=_id)
def test_content_types(case: dict[str, Any]) -> None:
    only = case["input"].get("only", {})
    types, count = detect_content_types(
        case["input"]["text"],
        pii=only.get("pii") is not False,
        suspicious=only.get("suspicious") is not False,
    )
    assert {"types": types, "count": count} == case["expect"]


@pytest.mark.parametrize("case", SCANS, ids=_id)
def test_content_scan(case: dict[str, Any]) -> None:
    from opentel_mcp._content import detect_content_types_u16

    only = case["input"].get("only", {})

    def detect(window: str) -> tuple[Any, int]:
        return detect_content_types_u16(
            window, only.get("pii") is not False, only.get("suspicious") is not False
        )

    scan = scan_result_with(detect, case["input"]["result"], case["input"]["maxScanBytes"])
    actual = (
        {"scan": None}
        if scan is None
        else {"scan": {"types": sorted(scan.types), "count": scan.count, "truncated": scan.truncated}}
    )
    assert actual == case["expect"]


class _Span:
    def __init__(self) -> None:
        self.events: list[dict[str, Any]] = []

    def is_recording(self) -> bool:
        return True

    def add_event(self, name: str, attributes: dict[str, Any]) -> None:
        self.events.append({"name": name, "attributes": attributes})


@pytest.mark.parametrize("case", DESCRIPTIONS, ids=_id)
def test_description_scan(case: dict[str, Any]) -> None:
    inp = case["input"]
    if "tool" in inp:
        assert {"texts": description_texts(inp["tool"])} == case["expect"]
        return
    raw = inp["config"]
    cfg = resolve_content_detection_config(
        {
            "enabled": True,
            **{{"suspiciousInstructions": "suspicious_instructions"}.get(k, k): v for k, v in raw.items()},
        },
        _no_warn,
    )
    span = _Span()
    scanner = DescriptionScanner(cfg)
    scanner.scan(inp["tools"], span)  # type: ignore[arg-type]
    scanner.scan(inp["tools"], span)  # type: ignore[arg-type]
    assert {"events": span.events} == case["expect"]


def test_to_u16_is_what_the_patterns_see() -> None:
    assert len(to_u16("\U0001f680")) == 2
