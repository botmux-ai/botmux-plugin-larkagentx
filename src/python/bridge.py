from __future__ import annotations

import hashlib
import json
import re
import uuid
from typing import Any

from cache import MappingCache


class BridgeError(Exception):
    def __init__(self, code: str, message: str, status: int = 500):
        super().__init__(message)
        self.code = code
        self.message = message
        self.status = status


REQUEST_ID_RE = re.compile(r"^[A-Za-z0-9_.:-]{1,128}$")


def _canonical_fingerprint(params: dict[str, Any]) -> str:
    content = {key: value for key, value in params.items() if key != "clientRequestId"}
    encoded = json.dumps(content, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(encoded.encode("utf-8")).hexdigest()


class LarkAgentXBridge:
    def __init__(self, config: dict[str, str], backend: Any = None):
        self.config = config
        identity = json.dumps([
            config.get("larkagentx_dir", ""),
            config.get("larkx_home", ""),
            config.get("account_id") or "default",
        ], ensure_ascii=False, separators=(",", ":"))
        namespace = hashlib.sha256(identity.encode("utf-8")).hexdigest()[:24]
        self.cache = MappingCache(config["cache_path"], namespace=namespace)
        self.owner = uuid.uuid4().hex
        self._backend = backend

    @property
    def backend(self) -> Any:
        if self._backend is None:
            # Imported lazily so rpc.ping, prerequisites and clear-cache never
            # instantiate a client, acquire locks, or start any listener.
            from larkx_backend import LarkxBackend

            self._backend = LarkxBackend(self.config, cache=self.cache)
        return self._backend

    def close(self) -> None:
        backend = self._backend
        if backend is not None and hasattr(backend, "close"):
            backend.close()
        self.cache.close()

    def prerequisites(self) -> dict[str, Any]:
        import importlib
        import platform

        try:
            module = importlib.import_module("larkx")
        except Exception as exc:
            raise BridgeError(
                "larkx_not_importable",
                f"Cannot import larkx from the configured LarkAgentX directory ({type(exc).__name__}).",
                503,
            ) from None
        return {
            "pythonVersion": platform.python_version(),
            "pythonPath": self.config.get("python_path", ""),
            "larkxVersion": str(getattr(module, "__version__", "unknown")),
        }

    def resolve_chat(self, params: dict[str, Any]) -> dict[str, Any]:
        chat_id = str(params.get("chatId", "")).strip()
        if chat_id.isdigit():
            return {"feedId": chat_id}
        if not re.match(r"^oc_[A-Za-z0-9_-]+$", chat_id):
            raise BridgeError("invalid_chat_id", "Expected a numeric id or oc_ open chat id.", 400)
        cached = self.cache.get_chat(chat_id)
        if cached:
            return cached
        info = self.backend.resolve_open_chat(chat_id, cache=self.cache)
        feed_id = str(info.get("feedId", ""))
        if not feed_id.isdigit():
            raise BridgeError("chat_not_found", "The open chat id could not be resolved unambiguously.", 404)
        normalized = {**info, "feedId": feed_id, "openChatId": chat_id}
        self.cache.put_chat(chat_id, normalized)
        return normalized

    def send_message(self, params: dict[str, Any]) -> dict[str, Any]:
        request_id = params.get("clientRequestId")
        if not isinstance(request_id, str) or not REQUEST_ID_RE.fullmatch(request_id):
            raise BridgeError("invalid_client_request_id", "clientRequestId must match the Botmux safe-id format.", 400)
        fingerprint = _canonical_fingerprint(params)
        cached = self.cache.get_idempotent(request_id, fingerprint)
        if cached is not None:
            return cached
        self.cache.begin_send(request_id, fingerprint, self.owner)
        try:
            result = self.backend.send_message(params)
            if not isinstance(result, dict) or not str(result.get("messageId", "")):
                raise BridgeError("invalid_upstream_response", "LarkAgentX did not return a message id.", 502)
            result.pop("deduplicated", None)
            if result.get("openMessageId"):
                self.cache.put_message(
                    str(result["openMessageId"]),
                    str(result["messageId"]),
                    str(params.get("chatId", "")),
                )
            self.cache.put_idempotent(request_id, fingerprint, result)
            self.cache.finish_send(request_id, self.owner)
            return result
        except Exception as exc:
            if isinstance(exc, BridgeError) and 400 <= exc.status < 500:
                self.cache.release_send(request_id, self.owner)
            else:
                self.cache.defer_send(request_id, self.owner)
            raise

    def dispatch(self, method: str, params: dict[str, Any]) -> Any:
        if method == "prerequisites":
            return self.prerequisites()
        if method == "clear_cache":
            self.cache.clear()
            return {"ok": True}
        if method == "resolve_chat":
            return self.resolve_chat(params)
        if method == "send_message":
            return self.send_message(params)

        methods = {
            "status": "status",
            "list_messages": "list_messages",
            "list_members": "list_members",
            "react": "react",
            "recall_message": "recall_message",
            "forward_message": "forward_message",
            "search": "search",
            "download_media": "download_media",
        }
        backend_method = methods.get(method)
        if not backend_method:
            raise BridgeError("method_not_found", f"Unknown worker method: {method}", 404)
        return getattr(self.backend, backend_method)(params)
