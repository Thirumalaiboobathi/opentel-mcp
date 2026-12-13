"""``instrument_mcp_server``: the public entry point."""

from __future__ import annotations

import contextlib
import logging
from typing import Any, Literal, TypeVar

from opentelemetry import trace

from . import _adapters as adapters
from ._config import resolve_options
from ._content import DescriptionScanner
from ._identity import identity_from_provider
from ._integrity import ToolIntegrityObserver
from ._listing import ToolsListRecorder
from ._metrics import MetricsRecorder
from ._recorder import ToolCallRecorder
from ._recording import ErrorRecordingConfig
from ._version import __version__

logger = logging.getLogger("opentel_mcp")

ServerT = TypeVar("ServerT")


def _resolve_target(server: Any) -> tuple[str, Any, Any] | None:
    """``(kind, lowlevel_server, high_level_server_or_None)`` or ``None`` when the server is not recognised."""
    # mcp 2.x MCPServer
    low = getattr(server, "_lowlevel_server", None)
    if low is not None and hasattr(low, "get_request_handler"):
        return "v2", low, server
    # mcp 1.x FastMCP
    low = getattr(server, "_mcp_server", None)
    if low is not None and hasattr(low, "request_handlers"):
        return "v1", low, server
    # mcp 2.x low-level Server
    if hasattr(server, "get_request_handler") and hasattr(server, "add_request_handler"):
        return "v2", server, None
    # mcp 1.x low-level Server
    if isinstance(getattr(server, "request_handlers", None), dict):
        return "v1", server, None
    return None


def instrument_mcp_server(
    server: ServerT,
    *,
    enabled: bool = True,
    enable_metrics: bool = True,
    fingerprinting: bool = True,
    error_recording: dict[str, Any] | ErrorRecordingConfig | None = None,
    setup_sdk: bool = False,
    service_name: str | None = None,
    exporter_url: str | None = None,
    flush_on_exit: bool | dict[str, int] | None = None,
    sdk_tracing: Literal["replace", "enrich"] = "replace",
    sensitive_tools: list[str] | None = None,
    secret_leak_detection: dict[str, Any] | None = None,
    tool_integrity: dict[str, Any] | None = None,
    caller_identity: dict[str, Any] | None = None,
    content_detection: dict[str, Any] | None = None,
    **unknown: Any,
) -> ServerT:
    """Instrument an MCP server's ``tools/call`` handler with OpenTelemetry spans and metrics.

    ``server`` is a low-level ``Server``, ``FastMCP`` (mcp 1.x) or ``MCPServer`` (mcp 2.x); the same object is
    returned. A low-level ``Server`` must have its ``tools/call`` handler registered first on mcp 2.x.

    Args:
        enabled: ``False`` makes this call a no-op.
        enable_metrics: record ``mcp.tool.calls`` / ``errors`` / ``silent_failures`` / ``duration``.
        fingerprinting: add ``mcp.failure.*`` attributes and the ``mcp.failure.category`` metric label.
        error_recording: ``{"mode": "full" | "normalized" | "none", "redactor": callable}``; also
            ``OTEL_MCP_ERROR_RECORDING_MODE``. ``full`` (default) records scrubbed, capped exceptions.
        setup_sdk: dev mode -- build a tracer and meter provider (needs the ``opentel-mcp[dev]`` extra).
        service_name: required when ``setup_sdk`` is true.
        exporter_url: with ``setup_sdk``, also POST spans as OTLP/HTTP JSON to this URL (opentel-mcp-ui).
        flush_on_exit: with ``setup_sdk``, flush on exit and on SIGTERM/SIGINT; ``{"timeout_ms": n}`` to tune.
        sdk_tracing: mcp 2.x only. ``"replace"`` (default) takes the SDK's ``tools/call`` span away and emits
            ours with the full contract. ``"enrich"`` keeps the SDK span and adds our attributes and metrics;
            the SDK then records thrown exceptions **raw** (no scrubbing, modes or caps), its ``error.type``
            is ``type(e).__qualname__`` or the JSON-RPC code, and it also spans bad-params and
            pre-initialize requests.
        sensitive_tools: tool names to audit (ADR 032): exact names and ``*`` wildcards (any run of characters; no
            other pattern syntax; case-sensitive). A matching call gets ``mcp.tool.sensitive = True`` and one
            ``mcp.audit.sensitive_call`` span event (outcome, ``mcp.tool.duration_ms``, failure category). Never
            arguments or results. Invalid entries warn once and are skipped. Default: nothing is audited.
        secret_leak_detection: ``{"enabled": bool, "max_scan_bytes": int}`` (ADR 030; opt-in, default off). Scans the
            ``text`` content items of successful and ``isError`` results for credential-shaped strings and records
            only ``mcp.tool.secret_leak.detected`` / ``.types`` / ``.count`` / ``.scan_truncated`` on the span and
            the ``mcp.tool.secret_leaks`` counter. ``max_scan_bytes`` (default 65536) is counted in UTF-16 code
            units, exactly like the JS package, not bytes. The matched text is never recorded. A signal, not a
            guarantee: pattern-based, and it never changes span status.
        tool_integrity: ``{"enabled": bool, "pins": {tool_name: "sha256:<64 hex>" | {"hash", "pinnedAt"?, "note"?}},
            "pins_file": path}`` (ADRs 029, 035; opt-in, default off). With it on, every ``tools/call`` span also gets
            ``mcp.tool.definition_hash`` and ``mcp.tool.pin_status`` (read from the cached hashes, never hashed per
            call), failed calls add ``mcp.tool.call.error`` with the pinned/observed hashes, and the first call after a
            change that fails validation or with an unknown name adds ``mcp.tool.integrity.suspected_rug_pull``.
            Hashes every tool definition (name, title, description, input/output schema, annotations) from each
            ``tools/list`` response and emits edge-triggered ``mcp.tool.integrity.changed`` / ``.pin_mismatch`` /
            ``.added`` / ``.removed`` events on the ``tools/list`` span plus the ``mcp.tool.integrity_violations``
            counter. Hashes and tool names only, never description or schema text. Detection, not prevention. Get the
            current hashes from ``server.get_tool_integrity_hashes()`` (dev mode with ``setup_sdk=True`` also prints a
            pins file once to stderr), or hash one definition with :func:`compute_tool_definition_hash`.
        caller_identity: ``{"enabled": bool, "salt": str, "source": "jwt-sub" | "client-id" | callable}`` (ADR 036;
            opt-in, default off). Adds ``mcp.caller.id_hash`` (SHA-256 of ``salt:subject``) to
            ``mcp.audit.sensitive_call`` events. Never the token, the raw subject or other claims. Enabling without a
            salt is refused with one warning.
        content_detection: ``{"enabled": bool, "pii": bool, "suspicious_instructions": bool, "descriptions": bool,
            "max_scan_bytes": int}`` (ADR 037; opt-in, default off, report-only). Types (``email``, ``phone``,
            ``card_number``, ``suspicious_pattern``) and counts only, in tool results and tool descriptions. Never
            the matched text; never blocks.

    Never raises into the host, with one exception: ``setup_sdk=True`` without ``service_name`` raises
    ``ValueError`` here, at startup.
    """
    options = resolve_options(
        enabled=enabled,
        enable_metrics=enable_metrics,
        fingerprinting=fingerprinting,
        error_recording=error_recording,
        setup_sdk=setup_sdk,
        service_name=service_name,
        exporter_url=exporter_url,
        flush_on_exit=flush_on_exit,
        sdk_tracing=sdk_tracing,
        sensitive_tools=sensitive_tools,
        secret_leak_detection=secret_leak_detection,
        tool_integrity=tool_integrity,
        caller_identity=caller_identity,
        content_detection=content_detection,
        **unknown,
    )
    try:
        _instrument(server, options)
    except Exception as exc:  # never throw into the host
        with contextlib.suppress(Exception):
            logger.warning(
                "opentel-mcp: instrumentation failed (%s); the server is running uninstrumented.",
                type(exc).__name__,
            )
    return server


def _instrument(server: Any, options: Any) -> None:
    if not options.enabled:
        return
    target = _resolve_target(server)
    if target is None:
        logger.warning(
            "opentel-mcp: %s is not a supported MCP server (expected a low-level Server, FastMCP (mcp 1.x) or "
            "MCPServer (mcp 2.x)); nothing was instrumented.",
            type(server).__name__,
        )
        return
    kind, lowlevel, high = target
    if adapters.already_instrumented(server) or adapters.already_instrumented(lowlevel):
        logger.warning(
            "opentel-mcp: this server is already instrumented; ignoring the second instrument_mcp_server() call."
        )
        return

    if options.setup_sdk:
        from ._dev import setup_dev_sdk

        dev = setup_dev_sdk(options)
        if dev is not None:
            _attach_shutdown(high if high is not None else lowlevel, dev)

    tracer = trace.get_tracer("opentel-mcp", __version__)
    metrics_recorder = MetricsRecorder() if options.enable_metrics else None
    recorder = ToolCallRecorder(options, tracer, metrics_recorder, "own")

    identity = identity_from_provider(
        trace.get_tracer_provider()
    )  # ADR 035: service.version / service.instance.id
    observer: ToolIntegrityObserver | None = None
    if options.tool_integrity.enabled:
        record_violation = (
            metrics_recorder.record_integrity_violation if metrics_recorder is not None else None
        )
        observer = ToolIntegrityObserver(
            options.tool_integrity, record_violation, print_pins=options.setup_sdk, identity=identity
        )
        recorder.integrity = observer
    descriptions = (
        DescriptionScanner(options.content_detection, identity)
        if options.content_detection.enabled and options.content_detection.descriptions
        else None
    )
    # ADR 039: always installed, so tools/call can tell listed names from untrusted ones (names only when nothing else is on).
    listing = ToolsListRecorder(
        tracer, observer, options.error_recording, recorder.state, descriptions, recorder.names
    )
    _attach_integrity_getter(high if high is not None else lowlevel, lowlevel, observer)

    if kind == "v1":
        installed = adapters.install_v1(lowlevel, recorder, listing)
    else:
        installed = adapters.install_v2_handler(lowlevel, recorder)
        if installed:
            recorder.span_mode = adapters.decide_sdk_tracing(lowlevel, options, recorder)
            if high is not None:
                adapters.install_cause_capture(high, recorder)
            if listing is not None:
                adapters.install_v2_list_handler(lowlevel, listing, recorder)

    if installed:
        adapters.mark_instrumented(server)
        adapters.mark_instrumented(lowlevel)
    else:
        logger.warning(
            "opentel-mcp: could not install the tools/call hook (unsupported mcp SDK shape); nothing was instrumented."
        )


def _attach_shutdown(obj: Any, dev: Any) -> None:
    """``server.shutdown()`` mirrors JS: flush and shut down the providers dev mode created."""
    try:
        if not hasattr(obj, "shutdown"):
            obj.shutdown = dev.shutdown
    except Exception:
        pass


def _attach_integrity_getter(outer: Any, lowlevel: Any, observer: ToolIntegrityObserver | None) -> None:
    """``server.get_tool_integrity_hashes()`` -> ``{tool name: "sha256:..."}`` from the last observation (``{}`` before any)."""
    for obj in (outer, lowlevel):
        try:
            if not hasattr(obj, "get_tool_integrity_hashes"):
                obj.get_tool_integrity_hashes = observer.tracker.get_hashes if observer is not None else dict
        except Exception:
            pass
