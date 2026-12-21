from __future__ import annotations

import base64
import hashlib
import os
import re
import tempfile
import time
from pathlib import Path
from types import SimpleNamespace
from typing import Any

from bridge import BridgeError
from proto5922 import ProtobufDecodeError, decode_chat_open_id_map, encode_pull_chat_open_id_by_ids_request


MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024
MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024


def _stable_id(seed: str, operation: str, length: int = 20) -> str:
    return hashlib.sha256(f"{seed}\0{operation}".encode("utf-8")).hexdigest()[:length]


def _request_uuid(seed: str, operation: str) -> str:
    digest = hashlib.sha256(f"{seed}\0packet\0{operation}".encode("utf-8")).hexdigest()[:32]
    return f"{digest[:8]}-{digest[8:12]}-5{digest[13:16]}-a{digest[17:20]}-{digest[20:32]}"


def _epoch_ms(value: Any) -> int | None:
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    if number <= 0:
        return None
    if number < 1e11:
        number *= 1000
    elif number > 1e14:
        number /= 1000
    return int(number)


def _localized(value: Any) -> str:
    if isinstance(value, str):
        return value
    if isinstance(value, dict):
        for key in ("zhCn", "zhCN", "enUs", "enUS", "text", "value", "name"):
            if isinstance(value.get(key), str) and value[key]:
                return value[key]
        for item in value.values():
            if isinstance(item, str) and item:
                return item
    return ""


class LarkxBackend:
    """Thin adapter over larkx synchronous gateway calls.

    It never constructs Listener/Storage/AgentDispatcher and never invokes
    mark_read/cmd40. Account credentials are read only by LarkAuth.
    """

    def __init__(self, config: dict[str, str], cache: Any = None):
        self.config = config
        if cache is None:
            from cache import MappingCache
            cache = MappingCache(config["cache_path"])
        self._send_cache = cache
        account_id = config.get("account_id", "")
        if account_id and not re.fullmatch(r"[A-Za-z0-9_-]{1,32}", account_id):
            raise BridgeError("invalid_config", "accountId must match [A-Za-z0-9_-]{1,32}.", 400)
        os.environ["LARKX_NO_DOTENV"] = "1"
        os.environ["LARKX_MARK_READ"] = "0"
        self._modules: SimpleNamespace | None = None
        self._auth: Any = None
        self._client: Any = None

    def modules(self) -> SimpleNamespace:
        if self._modules is None:
            try:
                from larkx import accounts, media
                from larkx.auth import LarkAuth
                from larkx.client import LarkClient
                from larkx.proto import compose, decoders, gateway, proto_pb2
            except Exception as exc:
                raise BridgeError(
                    "larkx_not_importable",
                    f"larkx imports failed ({type(exc).__name__}); check pythonPath and larkAgentXDir.",
                    503,
                ) from None
            self._modules = SimpleNamespace(
                accounts=accounts, media=media, LarkAuth=LarkAuth, LarkClient=LarkClient,
                compose=compose, decoders=decoders, gateway=gateway, packet=proto_pb2.Packet,
            )
        return self._modules

    def auth(self) -> Any:
        if self._auth is None:
            m = self.modules()
            self._auth = m.LarkAuth(account_id=self.config.get("account_id") or None)
        return self._auth

    def client(self) -> Any:
        if self._client is None:
            auth = self.auth()
            # LarkClient.__init__ fetches and saves missing profile fields. Do
            # not let a bridge operation write credentials.json implicitly.
            if not auth.app_key or not auth.user_id:
                raise BridgeError(
                    "auth_expired",
                    "LarkAgentX profile metadata is incomplete; complete the existing larkx login first. No credentials were changed.",
                    401,
                )
            try:
                self._client = self.modules().LarkClient(auth)
            except Exception as exc:
                if type(exc).__name__ == "AuthExpired":
                    raise BridgeError("auth_expired", "The larkx session is invalid or expired.", 401) from None
                raise BridgeError("unreachable", "Unable to validate the larkx session.", 503) from None
        return self._client

    def close(self) -> None:
        if self._client is not None:
            self._client.close()
            self._client = None

    def _call_envelope(
        self,
        cmd: int,
        *,
        request_message: Any = None,
        request_bytes: bytes | None = None,
        response_class: Any = None,
        request_id: str | None = None,
    ) -> Any:
        m = self.modules()
        client = self.client()
        request_id = request_id or _request_uuid(str(time.time_ns()), str(cmd))
        packet = m.gateway.build_packet(
            cmd, request_id, req_msg=request_message,
            req_bytes=request_bytes if request_message is None else None,
        )
        try:
            content = client._gateway_post(packet)
        except Exception as exc:
            status = getattr(getattr(exc, "response", None), "status_code", None)
            if isinstance(status, int) and status in (401, 403):
                raise BridgeError("auth_expired", f"Lark gateway rejected the session (HTTP {status}).", 401) from None
            if isinstance(status, int) and 400 <= status < 600:
                raise BridgeError(f"upstream_http_{status}", f"Lark gateway returned HTTP {status}.", status) from None
            raise BridgeError("unreachable", f"Lark gateway request failed ({type(exc).__name__}).", 503) from None
        try:
            response = m.packet.FromString(content)
        except Exception:
            raise BridgeError("invalid_upstream_response", "Lark gateway returned an invalid outer packet.", 502) from None
        # The real HTTP gateway wraps successful calls in generic response cmd=1;
        # direct echo of the request cmd is also observed/allowed for compatibility.
        if response.cmd not in (1, cmd):
            raise BridgeError("upstream_cmd_mismatch", "Lark gateway response command was neither generic response cmd=1 nor the request cmd.", 502)
        if response.cid != request_id:
            raise BridgeError("upstream_cid_mismatch", "Lark gateway response correlation id did not match.", 502)
        if int(response.status or 0) not in (0, 1, 200):
            raise BridgeError("upstream_error", f"Lark gateway rejected the operation (status {int(response.status)}).", 502)
        if response_class is None:
            return bytes(response.payload)
        if not response.payload:
            return {}
        try:
            return m.gateway.response_to_dict(response_class, response.payload)
        except Exception:
            raise BridgeError("invalid_upstream_response", "Lark gateway response payload could not be decoded.", 502) from None

    def _call_named(self, type_name: str, data: dict[str, Any] | None = None, request_id: str | None = None) -> Any:
        m = self.modules()
        try:
            cmd, request_class, response_class = m.gateway.resolve_cmd(type_name)
            request = m.gateway.request_from_dict(request_class, data or {}) if request_class else None
        except Exception:
            raise BridgeError("unsupported_protocol", f"The installed larkx does not expose {type_name}.", 501) from None
        return self._call_envelope(
            cmd, request_message=request, request_bytes=None if request else (b""),
            response_class=response_class, request_id=request_id,
        )

    def _call_raw(self, cmd: int, payload: bytes) -> bytes:
        return self._call_envelope(cmd, request_bytes=payload, response_class=None)

    def status(self, _params: dict[str, Any]) -> dict[str, Any]:
        auth = self.auth()
        if not auth.cookies:
            return {"authenticated": False, "user": None, "detail": "No larkx credentials are configured."}
        try:
            auth.require_valid()
        except Exception as exc:
            if type(exc).__name__ == "AuthExpired":
                return {"authenticated": False, "user": None, "detail": "The larkx session is invalid or expired."}
            raise BridgeError("unreachable", "LarkAgentX credential validation failed.", 503) from None
        profile: dict[str, Any] = {}
        try:
            fetched = auth.fetch_web_user()
            if isinstance(fetched, dict):
                profile = fetched
        except Exception:
            # Ticket validation already established online state. Fall back to
            # the local account display name without exposing credential paths.
            profile = {}
        user_id = str(profile.get("id") or auth.user_id or "")
        if not user_id:
            return {"authenticated": False, "user": None, "detail": "The larkx profile has no numeric user id."}
        name = str(
            profile.get("name") or profile.get("nickname") or profile.get("en_name")
            or self.modules().accounts.display_name(auth.account_id)
        )
        avatar = profile.get("avatar_url") or profile.get("avatarUrl")
        return {
            "authenticated": True,
            "user": {
                "id": user_id, "name": name or user_id,
                **({"avatarUrl": str(avatar)} if isinstance(avatar, str) and avatar.startswith(("https://", "http://")) else {}),
            },
            "version": "2.1.0",
        }

    def _chat_info(self, chat_id: str, entity: dict[str, Any]) -> dict[str, Any] | None:
        numeric_id = str(entity.get("id") or chat_id)
        open_chat_id = str(entity.get("openChatId") or "")
        if not numeric_id.isdigit() or not open_chat_id.startswith("oc_"):
            return None
        chat_type_value = entity.get("type")
        try:
            chat_type_number = int(chat_type_value or 0)
        except (TypeError, ValueError):
            chat_type_number = 0
        info = {
            "feedId": numeric_id,
            "openChatId": open_chat_id,
            "chatType": {1: "p2p", 2: "group", 3: "topic_group"}.get(chat_type_number, str(chat_type_value or "unknown").lower()),
            "isP2p": chat_type_number == 1,
        }
        if entity.get("name"):
            info["name"] = str(entity["name"])
        if entity.get("memberCount") is not None:
            info["memberCount"] = int(entity["memberCount"])
        return info

    def _cache_chat(self, cache: Any, numeric_id: str, entity: dict[str, Any]) -> dict[str, Any] | None:
        info = self._chat_info(numeric_id, entity)
        if info:
            cache.put_chat(info["openChatId"], info)
        return info

    def _scan_chat_candidates(self, chat_ids: list[str], target: str, cache: Any) -> dict[str, Any] | None:
        numeric_ids = list(dict.fromkeys(str(value) for value in chat_ids if str(value).isdigit()))
        found: dict[str, Any] | None = None
        for start in range(0, len(numeric_ids), 20):
            batch = numeric_ids[start:start + 20]
            try:
                response = self._call_named("chats.PullChatsByIdsRequest", {"chatIds": batch})
                for key, entity in (response.get("chats") or {}).items():
                    info = self._cache_chat(cache, str(key), entity)
                    if info and info["openChatId"] == target:
                        found = info
            except BridgeError as exc:
                if exc.status not in (400, 404, 501):
                    raise
            if found:
                return found
        for start in range(0, len(numeric_ids), 50):
            batch = numeric_ids[start:start + 50]
            try:
                payload = self._call_raw(5922, encode_pull_chat_open_id_by_ids_request(batch))
                mapping = decode_chat_open_id_map(payload)
            except (BridgeError, ProtobufDecodeError, ValueError) as exc:
                status = exc.status if isinstance(exc, BridgeError) else 400
                if status in (400, 404, 501) and len(batch) > 1:
                    midpoint = len(batch) // 2
                    found = self._scan_chat_candidates(batch[:midpoint], target, cache) or self._scan_chat_candidates(batch[midpoint:], target, cache)
                    if found:
                        return found
                    continue
                if status not in (400, 404, 501):
                    raise
                continue
            for numeric_id, open_chat_id in mapping.items():
                if open_chat_id.startswith("oc_"):
                    cache.put_chat(open_chat_id, {"feedId": numeric_id, "openChatId": open_chat_id})
                    if open_chat_id == target:
                        found = {"feedId": numeric_id, "openChatId": open_chat_id}
            if found:
                return found
        return None

    def resolve_open_chat(self, open_chat_id: str, cache: Any = None) -> dict[str, Any]:
        # cache is injected by ChatResolver in tests; production uses a tiny
        # adapter to avoid a circular import at module import time.
        if cache is None:
            from cache import MappingCache
            cache = MappingCache(self.config["cache_path"])
        # Feed cards cover recent P2P/topic/group chats and include full Chat
        # entities with openChatId=134. No read-position API is used.
        cursor = 0
        for _page in range(3):
            data: dict[str, Any] = {
                "type": "INBOX", "pullType": "LOAD_MORE" if cursor else "REFRESH", "count": 100,
            }
            if cursor:
                data["cursor"] = cursor
            response = self._call_named("feed.PullFeedCardsRequest", data)
            for key, entity in (response.get("chats") or {}).items():
                info = self._cache_chat(cache, str(key), entity)
                if info and info["openChatId"] == open_chat_id:
                    return info
            candidates = [
                str(card.get("id")) for card in (response.get("cards") or [])
                if card.get("type") in (1, "CHAT") and str(card.get("id", "")).isdigit()
            ]
            found = self._scan_chat_candidates(candidates, open_chat_id, cache)
            if found:
                return found
            try:
                cursor = int(response.get("nextCursor") or 0)
            except (TypeError, ValueError):
                cursor = 0
            if not cursor or not response.get("cards"):
                break
        # Joined-group enumeration supplies bounded numeric candidates. Batch
        # size 50 follows the observed cmd5922 server limit.
        update_time = 0
        for _page in range(10):
            data = {"type": "JOIN", "count": 50}
            if update_time:
                data["updateTime"] = update_time
            response = self._call_named("chats.PullGroupChatsRequest", data)
            found = self._scan_chat_candidates([str(value) for value in (response.get("chatIds") or [])], open_chat_id, cache)
            if found:
                return found
            try:
                update_time = int(response.get("nextUpdateTime") or 0)
            except (TypeError, ValueError):
                update_time = 0
            if not response.get("hasMore") or not update_time or not response.get("chatIds"):
                break
        raise BridgeError("chat_not_found", "oc_ id was not found in bounded feed/joined-group candidates.", 404)

    def _normalize_message(self, raw: dict[str, Any], chat_id: str) -> dict[str, Any]:
        decoded = self.modules().decoders.message_dict(raw, chat_id=chat_id)
        return {
            "messageId": str(decoded.get("msg_id") or ""),
            "feedId": str(decoded.get("chat_id") or chat_id),
            "createTimeMs": _epoch_ms(decoded.get("create_time")),
            "senderId": str(decoded.get("from_id") or "") or None,
            "text": str(decoded.get("content") or ""),
            "position": int(decoded.get("position") or 0),
            "_raw": raw,
            "_decoded": decoded,
        }

    def _public_message(self, message: dict[str, Any], senders: dict[str, dict[str, Any]] | None = None) -> dict[str, Any]:
        sender = (senders or {}).get(str(message.get("senderId") or ""), {})
        return {
            "messageId": message["messageId"],
            "feedId": message["feedId"],
            **({"createTimeMs": message["createTimeMs"]} if message.get("createTimeMs") else {}),
            **({"senderId": message["senderId"]} if message.get("senderId") else {}),
            **({"senderName": _localized(sender.get("displayName")) or str(sender.get("name") or "")} if sender else {}),
            "text": message.get("text", ""),
            "position": message.get("position", 0),
        }

    def list_messages(self, params: dict[str, Any]) -> dict[str, Any]:
        chat_id = str(params.get("chatId", ""))
        if not chat_id.isdigit():
            raise BridgeError("invalid_chat_id", "list_messages requires a resolved numeric chat id.", 400)
        try:
            limit = max(1, min(100, int(params.get("limit", 20))))
        except (TypeError, ValueError):
            raise BridgeError("invalid_request", "limit must be an integer.", 400) from None
        before = str(params.get("beforePosition", ""))
        if before and not before.isdigit():
            raise BridgeError("invalid_request", "beforePosition must be numeric.", 400)
        chat_response = self._call_named("chats.PullChatsByIdsRequest", {"chatIds": [chat_id]})
        chats = chat_response.get("chats") or {}
        chat_info = chats.get(chat_id) or next(iter(chats.values()), {})
        try:
            latest = int(before) - 1 if before else int(chat_info.get("lastMessagePosition") or 0)
        except (TypeError, ValueError):
            latest = 0
        if latest <= 0:
            return {"messages": [], "hasMore": False}
        first = max(1, latest - limit + 1)
        requested_positions = list(range(first, latest + 1))
        response = self._call_named("messages.PullMessagesByPositionsRequest", {
            "chatId": chat_id, "positions": requested_positions,
        })
        messages = []
        for position_key, raw in (response.get("messages") or {}).items():
            if not raw.get("position"):
                raw = {**raw, "position": int(position_key)}
            messages.append(self._normalize_message(raw, chat_id))
        messages = [message for message in messages if message["messageId"].isdigit()]
        messages.sort(key=lambda message: message.get("position", 0))
        sender_ids = list(dict.fromkeys(message["senderId"] for message in messages if message.get("senderId")))
        senders: dict[str, dict[str, Any]] = {}
        if sender_ids:
            try:
                sender_response = self._call_named("chatters.PullChattersByIdsRequest", {"chatterIds": sender_ids, "needBotInfo": True})
                senders = sender_response.get("chatters") or {}
            except BridgeError as exc:
                if exc.status not in (400, 404, 501):
                    raise
        positions = [message["position"] for message in messages if message.get("position")]
        return {
            "messages": [self._public_message(message, senders) for message in messages],
            "hasMore": len(messages) >= limit and min(positions) > 1 if positions else False,
            **({"beforePosition": str(min(positions))} if positions else {}),
        }

    def list_members(self, params: dict[str, Any]) -> dict[str, Any]:
        chat_id = str(params.get("chatId", ""))
        if not chat_id.isdigit():
            raise BridgeError("invalid_chat_id", "list_members requires a resolved numeric chat id.", 400)
        limit = max(1, min(100, int(params.get("limit", 50))))
        collected: dict[str, dict[str, Any]] = {}
        cursor = ""
        for _page in range(3):
            data: dict[str, Any] = {"chatId": chat_id, "needChatters": True, "limit": min(100, limit)}
            if cursor:
                data["cursor"] = cursor
            response = self._call_named("chats.PullChatChattersRequest", data)
            for key, member in (response.get("chatters") or {}).items():
                collected[str(member.get("id") or key)] = member
            cursor = str(response.get("nextCursor") or "")
            if not cursor or len(collected) >= limit:
                break
        if collected:
            hydration = self._call_named("chatters.PullChattersByIdsRequest", {
                "chatterIds": list(collected)[:100], "needBotInfo": True,
            })
            for user_id, member in (hydration.get("chatters") or {}).items():
                collected[str(user_id)] = {**collected.get(str(user_id), {}), **member}
        query = str(params.get("q", "")).strip().casefold()
        members = []
        for user_id, member in collected.items():
            name = _localized(member.get("displayName")) or str(member.get("name") or user_id)
            en_name = str(member.get("enUsName") or "")
            pinyin = str(member.get("namePinyin") or "")
            if query and query not in " ".join((name, en_name, pinyin, user_id)).casefold():
                continue
            kind = member.get("type")
            members.append({
                "userId": user_id,
                **({"openId": str(member["openId"])} if member.get("openId") else {}),
                "name": name,
                **({"enName": en_name} if en_name else {}),
                **({"pinyin": pinyin} if pinyin else {}),
                "userType": str(kind or "user").lower(),
                "isBot": kind in (2, 3, "BOT", "AI"),
            })
            if len(members) >= limit:
                break
        return {"members": members}

    def _is_thread_chat(self, chat_id: str) -> bool:
        response = self._call_named("chats.PullChatsByIdsRequest", {"chatIds": [chat_id]})
        chats = response.get("chats") or {}
        info = chats.get(chat_id) or next(iter(chats.values()), None)
        if info is None:
            raise BridgeError("chat_mode_unavailable", "Unable to verify chat mode; refusing a possibly misplaced thread reply.", 502)
        return bool(self.modules().decoders.is_thread_chat(info))

    def _send_composed(self, request: Any, seed: str, operation: str) -> dict[str, Any]:
        request.cid = _stable_id(seed, operation)
        response_class = self.modules().gateway.resolve_type("messages.PutMessageResponse")
        response = self._call_envelope(
            5, request_message=request, response_class=response_class,
            request_id=_request_uuid(seed, operation),
        )
        raw = response.get("message") or {}
        message = self._normalize_message(raw, str(request.chatId)) if raw else {}
        message_id = str(message.get("messageId") or raw.get("id") or "")
        if not message_id.isdigit() or message_id.startswith("-"):
            raise BridgeError("send_unconfirmed", "Lark gateway did not confirm a valid message id; retry with the same clientRequestId.", 502)
        return {
            "messageId": message_id,
            "sentAt": message.get("createTimeMs") or int(time.time() * 1000),
        }

    def send_message(self, params: dict[str, Any]) -> dict[str, Any]:
        chat_id = str(params.get("chatId", ""))
        scope = params.get("scope", "chat")
        if not chat_id.isdigit() or scope not in ("chat", "thread"):
            raise BridgeError("invalid_request", "A numeric chatId and valid scope are required.", 400)
        root_id = str(params.get("rootMessageId", ""))
        reply_id = str(params.get("replyToMessageId", ""))
        if (root_id and not root_id.isdigit()) or (reply_id and not reply_id.isdigit()) or (scope == "thread" and not root_id):
            raise BridgeError("invalid_request", "Thread root and quote ids must be resolved numeric ids.", 400)
        seed = str(params["clientRequestId"])
        target = reply_id or root_id
        thread_chat = self._is_thread_chat(chat_id) if scope == "thread" else False
        quote = scope == "chat" and bool(reply_id)
        mentions = []
        for mention in params.get("mentions") or []:
            user_id = str(mention.get("userId", ""))
            if not user_id.isdigit():
                raise BridgeError("unsupported_mention_all", "Only numeric user mentions are supported by this larkx composer.", 400)
            mentions.append({"user_id": user_id, "name": str(mention.get("name") or user_id)})
        attachments = params.get("attachments") or []
        if not isinstance(attachments, list) or len(attachments) > 5:
            raise BridgeError("invalid_attachments", "attachments must contain at most five items.", 400)
        operations: list[tuple[str, str, Any]] = []
        ordered_attachments = [item for item in attachments if item.get("kind") == "file"] + [
            item for item in attachments if item.get("kind") == "image"
        ]
        for index, attachment in enumerate(ordered_attachments):
            kind = attachment.get("kind")
            if kind not in ("image", "file"):
                raise BridgeError("invalid_attachments", "Attachment kind must be image or file.", 400)
            operations.append((f"{kind}-{index}", kind, attachment))
        text = str(params.get("text", ""))
        if text.strip() or not operations:
            operations.append(("rich-message", "text", text))

        results: list[dict[str, Any]] = []
        cache = self._send_cache
        for operation, kind, value in operations:
            cached = cache.get_operation(seed, operation)
            if cached is not None:
                results.append(cached)
                continue
            if kind == "text":
                editor = params.get("editorType", "rich")
                request = self.modules().compose.message_request(
                    chat_id,
                    text=value if editor == "simple" else None,
                    markdown=None if editor == "simple" else value,
                    mentions=mentions,
                    root_id=target or None,
                    thread_chat=thread_chat,
                    quote=quote,
                )
            else:
                data, name, mime = self._decode_attachment(value)
                with tempfile.TemporaryDirectory(prefix=".larkagentx-upload-", dir=str(Path(self.config["cache_path"]).parent)) as directory:
                    path = Path(directory) / name
                    with path.open("xb") as handle:
                        handle.write(data)
                    if kind == "image":
                        image_key = self.modules().media.upload_image(self.auth(), str(path))
                        request = self.modules().compose.message_request(
                            chat_id, image_key=image_key, root_id=target or None,
                            thread_chat=thread_chat, quote=quote,
                        )
                    else:
                        uploaded = self.modules().media.upload_file(self.auth(), str(path))
                        uploaded["mime"] = mime
                        request = self.modules().compose.message_request(
                            chat_id, file=uploaded, root_id=target or None,
                            thread_chat=thread_chat, quote=quote,
                        )
            result = self._send_composed(request, seed, operation)
            cache.put_operation(seed, operation, result)
            results.append(result)
        primary = results[0]
        return {
            **primary,
            **({"extraMessageIds": [result["messageId"] for result in results[1:]]} if len(results) > 1 else {}),
        }

    def _decode_attachment(self, attachment: dict[str, Any]) -> tuple[bytes, str, str]:
        name = str(attachment.get("name", "")).strip()
        mime = str(attachment.get("mimeType", "")).lower()
        encoded = attachment.get("dataBase64")
        if not name or name in (".", "..") or len(name.encode("utf-8")) > 255 or re.search(r'[<>:"/\\|?*\x00-\x1f\x7f]', name):
            raise BridgeError("invalid_attachment_name", "Unsafe attachment filename.", 400)
        if not isinstance(encoded, str) or not encoded:
            raise BridgeError("invalid_attachment_base64", "Attachment dataBase64 is required.", 400)
        try:
            data = base64.b64decode(encoded, validate=True)
        except Exception:
            raise BridgeError("invalid_attachment_base64", "Attachment base64 is invalid.", 400) from None
        if not data or len(data) > MAX_ATTACHMENT_BYTES or base64.b64encode(data).decode("ascii") != encoded:
            raise BridgeError("invalid_attachment_base64", "Attachment is empty, oversized or non-canonical.", 400)
        return data, name, mime

    def react(self, params: dict[str, Any]) -> dict[str, Any]:
        message_id = str(params.get("messageId", ""))
        emoji = str(params.get("emoji", ""))
        action = params.get("action", "add")
        if not message_id.isdigit() or not emoji:
            raise BridgeError("invalid_request", "Numeric messageId and emoji are required.", 400)
        if action == "remove":
            self._call_named("reactions.DeleteReactionRequest", {"messageId": message_id, "reactionType": emoji})
        elif action == "add":
            self._call_named("reactions.PutReactionRequest", {"messageId": message_id, "reactionType": emoji})
        else:
            raise BridgeError("invalid_request", "action must be add or remove.", 400)
        return {"ok": True, "messageId": message_id, "emoji": emoji}

    def recall_message(self, params: dict[str, Any]) -> dict[str, Any]:
        message_id = str(params.get("messageId", ""))
        if not message_id.isdigit():
            raise BridgeError("invalid_message_id", "Numeric messageId is required.", 400)
        self._call_named("messages.DeleteMessageRequest", {"id": message_id})
        return {"ok": True, "messageId": message_id}

    def forward_message(self, params: dict[str, Any]) -> dict[str, Any]:
        message_id = str(params.get("messageId", ""))
        target = str(params.get("targetChatId", ""))
        if not message_id.isdigit() or not target.isdigit():
            raise BridgeError("invalid_request", "Numeric messageId and targetChatId are required.", 400)
        operation = f"forward-{message_id}-to-{target}"
        seed = _stable_id(message_id, target)
        response = self._call_named("messages.PutTransmitMessageRequest", {
            "chatIds": [target], "messageId": message_id, "cids": {target: _stable_id(seed, operation)},
        }, request_id=_request_uuid(seed, operation))
        ids = self.client()._forwarded_ids(response, target)
        if not ids:
            raise BridgeError("forward_unconfirmed", "Forward was not confirmed; no fallback operation was attempted.", 502)
        return {"ok": True, "messageIds": ids}

    def search(self, params: dict[str, Any]) -> dict[str, Any]:
        query = str(params.get("query", "")).strip()
        if not query:
            raise BridgeError("invalid_request", "query must be non-empty.", 400)
        try:
            results = self.client().search(query)
        except BridgeError:
            raise
        except Exception:
            raise BridgeError("search_failed", "LarkAgentX universal search failed.", 502) from None
        chat_id = str(params.get("chatId", ""))
        if chat_id:
            results = [item for item in results if str(item.get("id", "")) == chat_id]
        limit = max(1, min(100, int(params.get("limit", 20))))
        return {"results": results[:limit], "scope": "users_and_groups"}

    def download_media(self, params: dict[str, Any]) -> dict[str, Any]:
        message_id = str(params.get("messageId", ""))
        media_type = str(params.get("mediaType", ""))
        if not message_id.isdigit() or media_type not in ("image", "file"):
            raise BridgeError("invalid_request", "Numeric messageId and image/file mediaType are required.", 400)
        response = self._call_named("messages.PullMessagesByIdsRequest", {"messageIds": [message_id]})
        messages = [
            self.modules().decoders.message_dict(raw)
            for raw in (response.get("messages") or {}).values()
            if str(raw.get("id")) == message_id
        ]
        if len(messages) != 1:
            raise BridgeError("message_not_found", "The media message was not found unambiguously.", 404)
        message = messages[0]
        expected_types = (5,) if media_type == "image" else (3, 15)
        if message.get("msg_type") not in expected_types:
            raise BridgeError("media_type_mismatch", "Message resource type does not match mediaType.", 400)
        media = self.modules().media
        key = media.extract_resource_key(message.get("msg_type", 0), message.get("content_data") or {})
        if not key or (params.get("mediaKey") and str(params["mediaKey"]) != key):
            raise BridgeError("media_not_found", "Requested media key was not found in the message.", 404)
        url = media.message_resource_url(
            message_id, key, str(message.get("chat_id") or ""), host=self.auth().region.file_host,
        )
        try:
            content, content_type = media.download(self.auth(), url, max_bytes=MAX_DOWNLOAD_BYTES)
        except Exception:
            raise BridgeError("download_failed", "Media download failed or exceeded the 20 MiB limit.", 502) from None
        return {
            "dataBase64": base64.b64encode(content).decode("ascii"),
            "mimeType": str(content_type).split(";", 1)[0] or "application/octet-stream",
            "name": str((message.get("content_data") or {}).get("fileName") or key),
            "size": len(content),
        }
