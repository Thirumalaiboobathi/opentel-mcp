"""Pre-release fixes: untrusted tool names (ADR 039) and the ``auth_failures`` counter, against the shared fixtures."""

from __future__ import annotations

from typing import Any

import pytest

from opentel_mcp import _contract as c
from opentel_mcp import _toolname
from opentel_mcp._classify import is_auth_failure
from opentel_mcp._toolname import ToolNameRegistry
from tests.conftest import load_conformance, py_cases

NAMES = py_cases("cases/tool-name.json")
AUTH = py_cases("cases/auth-count.json")


def _run(
    listings: list[list[str]], names: list[str], prelisting: list[str] | None = None
) -> list[dict[str, Any]]:
    reg = ToolNameRegistry()
    for n in prelisting or []:
        reg.resolve(n)
    for listing in listings:
        reg.observe_listing([{"name": n} for n in listing])
    out: list[dict[str, Any]] = []
    for n in names:
        r = reg.resolve(n)
        out.append(
            {"known": True, "name": r.name}
            if r.known
            else {"known": False, "name": r.name, "attrName": r.attr_name, "nameHash": r.name_hash}
        )
    return out


def test_suites_are_nontrivial() -> None:
    assert len(NAMES) > 12 and len(AUTH) > 25


@pytest.mark.parametrize("case", NAMES, ids=lambda x: str(x["id"])[:48])
def test_tool_name_fixture(case: dict[str, Any]) -> None:
    i = case["input"]
    assert _run(i.get("listings", []), i["names"], i.get("prelisting")) == case["expect"]


@pytest.mark.parametrize("case", AUTH, ids=lambda x: str(x["id"])[:48])
def test_auth_count_fixture(case: dict[str, Any]) -> None:
    i = case["input"]
    err = None if "message" not in i else {"message": i["message"], **i.get("props", {})}
    assert is_auth_failure(i["category"], err) is case["expect"]["counted"]


def test_contract_and_patterns_mirror_core() -> None:
    contract = load_conformance("contract.json")["security"]
    tn = contract["toolName"]
    assert (tn["unknownPlaceholder"], tn["maxAttributeLength"], tn["hashLength"]) == (
        c.UNKNOWN_TOOL_NAME,
        c.MAX_TOOL_NAME_ATTR_LENGTH,
        c.TOOL_NAME_HASH_LENGTH,
    )
    assert (tn["maxKnownNames"], tn["maxPrelistingNames"]) == (c.MAX_KNOWN_TOOL_NAMES, c.MAX_PRELISTING_NAMES)
    patterns = load_conformance("patterns.json")["toolNamePatterns"]
    assert patterns["prelisting"] == _toolname.PRELISTING_NAME_PATTERN
    assert patterns["strip"] == _toolname.STRIP_PATTERN
    assert c.ATTR_TOOL_NAME_HASH in contract["spanAttributes"]
