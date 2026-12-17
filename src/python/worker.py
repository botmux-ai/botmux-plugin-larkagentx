#!/usr/bin/env python3
"""LarkAgentX worker owned by botmux-plugin-larkagentx.

Protocol: one JSON-RPC 2.0 object per stdin/stdout line. There is intentionally
no startup banner, traceback, account dump, cookie dump or network listener.
"""
from __future__ import annotations

import contextlib
import io
import json
import os
import signal
import sys
from pathlib import Path
from typing import Any

MAX_LINE_BYTES = 64 * 1024 * 1024
os.umask(0o077)
os.environ.setdefault("LARKX_NO_DOTENV", "1")
os.environ.setdefault("LARKX_MARK_READ", "0")

# python -I omits the script directory. Re-add only this plugin-owned directory,
# then append (not prepend) the read-only LarkAgentX source root for `import larkx`.
PLUGIN_PYTHON_DIR = str(Path(__file__).resolve().parent)
if PLUGIN_PYTHON_DIR not in sys.path:
    sys.path.insert(0, PLUGIN_PYTHON_DIR)
LARKAGENTX_DIR = str(Path(os.environ.get("LARKAGENTX_DIR", "/root/iserver/LarkAgentX")).expanduser().resolve())
if LARKAGENTX_DIR not in sys.path:
    sys.path.append(LARKAGENTX_DIR)

from bridge import BridgeError, LarkAgentXBridge  # noqa: E402


def _write(stream: Any, payload: dict[str, Any]) -> None:
    stream.write(json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8") + b"\n")
    stream.flush()


def _error(request_id: Any, code: str, message: str, status: int) -> dict[str, Any]:
    return {"jsonrpc": "2.0", "id": request_id, "error": {"code": code, "message": message, "status": status}}


def main() -> int:
    request_stream = sys.stdin.buffer
    response_stream = sys.stdout.buffer
    config = {
        "larkagentx_dir": LARKAGENTX_DIR,
        "larkx_home": os.environ.get("LARKX_HOME", ""),
        "account_id": os.environ.get("LARKAGENTX_ACCOUNT_ID", ""),
        "cache_path": os.environ.get(
            "LARKAGENTX_CACHE_PATH",
            str(Path(PLUGIN_PYTHON_DIR).parent / "larkagentx-cache.sqlite3"),
        ),
        "python_path": sys.executable,
    }
    bridge = LarkAgentXBridge(config)
    try:
        while True:
            line = request_stream.readline(MAX_LINE_BYTES + 1)
            if not line:
                break
            if len(line) > MAX_LINE_BYTES and not line.endswith(b"\n"):
                _write(response_stream, _error(None, "payload_too_large", "RPC line is too large.", 413))
                break
            try:
                request = json.loads(line)
                if not isinstance(request, dict):
                    raise ValueError("not an object")
            except (ValueError, UnicodeDecodeError):
                _write(response_stream, _error(None, "invalid_json", "Expected one JSON object per line.", 400))
                continue
            request_id = request.get("id")
            method = request.get("method")
            params = request.get("params", {})
            if method == "rpc.ping":
                if request_id is not None:
                    _write(response_stream, {"jsonrpc": "2.0", "id": request_id, "result": {"ok": True, "protocol": 1}})
                continue
            if not isinstance(method, str) or not isinstance(params, dict):
                if request_id is not None:
                    _write(response_stream, _error(request_id, "invalid_request", "method and object params are required.", 400))
                continue
            try:
                # Third-party imports and gateway calls are not allowed to write
                # protocol stdout or leak diagnostic context to stderr.
                with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
                    result = bridge.dispatch(method, params)
                if request_id is not None:
                    _write(response_stream, {"jsonrpc": "2.0", "id": request_id, "result": result})
            except BridgeError as exc:
                if request_id is not None:
                    _write(response_stream, _error(request_id, exc.code, exc.message, exc.status))
            except ValueError as exc:
                if str(exc) == "idempotency_conflict":
                    if request_id is not None:
                        _write(response_stream, _error(request_id, "idempotency_conflict", "clientRequestId was used with different content.", 409))
                elif str(exc) == "send_in_progress":
                    if request_id is not None:
                        _write(response_stream, _error(request_id, "send_in_progress", "The same send is active in another worker; retry after it finishes or its lease expires.", 409))
                elif str(exc) == "cache_busy":
                    if request_id is not None:
                        _write(response_stream, _error(request_id, "cache_busy", "A send is active; cache was not cleared.", 409))
                elif request_id is not None:
                    _write(response_stream, _error(request_id, "invalid_request", "Worker rejected an invalid value.", 400))
            except Exception as exc:
                if request_id is not None:
                    _write(response_stream, _error(
                        request_id,
                        "worker_error",
                        f"LarkAgentX operation failed ({type(exc).__name__}); sensitive upstream details were suppressed.",
                        500,
                    ))
    except KeyboardInterrupt:
        pass
    finally:
        bridge.close()
    return 0


def _handle_sigterm(_signum, _frame):
    raise KeyboardInterrupt()


signal.signal(signal.SIGTERM, _handle_sigterm)

if __name__ == "__main__":
    raise SystemExit(main())
