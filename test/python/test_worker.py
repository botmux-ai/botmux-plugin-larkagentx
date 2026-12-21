from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
PYTHON_SRC = ROOT / "src" / "python"
sys.path.insert(0, str(PYTHON_SRC))

from bridge import BridgeError, LarkAgentXBridge
from cache import MappingCache
from larkx_backend import LarkxBackend
from proto5922 import (
    ProtobufDecodeError,
    decode_chat_open_id_map,
    encode_pull_chat_open_id_by_ids_request,
    encode_varint,
    iter_fields,
)


def _field(number: int, wire: int) -> bytes:
    return encode_varint((number << 3) | wire)


def _bytes_field(number: int, value: bytes) -> bytes:
    return _field(number, 2) + encode_varint(len(value)) + value


def _string_field(number: int, value: str) -> bytes:
    return _bytes_field(number, value.encode("utf-8"))


class Proto5922Tests(unittest.TestCase):
    def test_numeric_request_and_int64_map_response_round_trip(self):
        ids = ["1", "128", "300", "9007199254740993"]
        encoded = encode_pull_chat_open_id_by_ids_request(ids)
        self.assertEqual(
            [(field.number, field.wire_type, field.value) for field in iter_fields(encoded)],
            [(1, 0, 1), (1, 0, 128), (1, 0, 300), (1, 0, 9007199254740993)],
        )
        entries = []
        for numeric, open_id in [(1, "oc_one"), (9007199254740993, "oc_large")]:
            entry = _field(1, 0) + encode_varint(numeric) + _string_field(2, open_id)
            entries.append(_field(1, 2) + encode_varint(len(entry)) + entry)
        unknown = _field(99, 0) + encode_varint(7)
        decoded = decode_chat_open_id_map(unknown + b"".join(entries))
        self.assertEqual(decoded, {"1": "oc_one", "9007199254740993": "oc_large"})
        self.assertNotIn("oc_", encoded.decode("latin1"))

    def test_rejects_string_form_oversized_batches_and_malformed_response(self):
        with self.assertRaises(ValueError):
            encode_pull_chat_open_id_by_ids_request(["oc_not_numeric"])
        with self.assertRaises(ValueError):
            encode_pull_chat_open_id_by_ids_request([str(i) for i in range(1, 52)])
        with self.assertRaises(ProtobufDecodeError):
            decode_chat_open_id_map(b"\x0a\xff")
        with self.assertRaises(ProtobufDecodeError):
            decode_chat_open_id_map(b"\x00")


class FakeBackend:
    def __init__(self):
        self.chat_calls = 0
        self.send_calls = 0
        self.read_calls = []
        self.fail_after_file = False

    def resolve_open_chat(self, chat_id, cache=None):
        self.chat_calls += 1
        return {"feedId": "123", "openChatId": chat_id, "chatType": "group"}

    def send_message(self, params):
        self.send_calls += 1
        return {"messageId": "9001", "sentAt": 1764500000000}

    def list_messages(self, params):
        self.read_calls.append(("list_messages", params))
        return {"messages": [], "hasMore": False}


class BridgeAndCacheTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.config = {
            "cache_path": str(Path(self.temp.name) / "cache.sqlite3"),
            "account_id": "default",
            "larkagentx_dir": "/unused",
            "larkx_home": "",
            "python_path": sys.executable,
        }

    def tearDown(self):
        self.temp.cleanup()

    def test_chat_cache_and_durable_idempotency(self):
        backend = FakeBackend()
        bridge = LarkAgentXBridge(self.config, backend=backend)
        try:
            first = bridge.resolve_chat({"chatId": "oc_group"})
            second = bridge.resolve_chat({"chatId": "oc_group"})
            self.assertEqual(first["feedId"], second["feedId"])
            self.assertEqual(backend.chat_calls, 1)
            request = {"clientRequestId": "req-1", "chatId": "123", "text": "hello"}
            sent = bridge.send_message(request)
            replay = bridge.send_message(request)
            self.assertEqual(sent["messageId"], "9001")
            self.assertTrue(replay["deduplicated"])
            self.assertEqual(backend.send_calls, 1)
            with self.assertRaisesRegex(ValueError, "idempotency_conflict"):
                bridge.send_message({**request, "text": "different"})
        finally:
            bridge.close()

    def test_partial_request_fingerprint_is_persistent(self):
        cache = MappingCache(self.config["cache_path"])
        cache.begin_send("req-partial", "fingerprint-a", "owner-a")
        cache.put_operation("req-partial", "file-0", {"messageId": "1"})
        with self.assertRaisesRegex(ValueError, "idempotency_conflict"):
            cache.begin_send("req-partial", "fingerprint-b", "owner-b")
        cache.release_send("req-partial", "owner-a")
        cache.clear()
        self.assertIsNone(cache.get_operation("req-partial", "file-0"))
        cache.close()

    def test_accounts_have_isolated_chat_and_idempotency_namespaces(self):
        backend_a, backend_b = FakeBackend(), FakeBackend()
        bridge_a = LarkAgentXBridge({**self.config, "account_id": "a"}, backend=backend_a)
        bridge_b = LarkAgentXBridge({**self.config, "account_id": "b"}, backend=backend_b)
        try:
            bridge_a.resolve_chat({"chatId": "oc_shared"})
            bridge_b.resolve_chat({"chatId": "oc_shared"})
            self.assertEqual((backend_a.chat_calls, backend_b.chat_calls), (1, 1))
            request = {"clientRequestId": "same-request", "chatId": "123", "text": "hello"}
            bridge_a.send_message(request)
            result_b = bridge_b.send_message(request)
            self.assertEqual(backend_b.send_calls, 1)
            self.assertNotIn("deduplicated", result_b)
        finally:
            bridge_a.close()
            bridge_b.close()

    def test_lru_pruning_is_scoped_per_namespace(self):
        now = [2001]
        cache_a = MappingCache(self.config["cache_path"], namespace="account-a", clock=lambda: now[0])
        cache_b = MappingCache(self.config["cache_path"], namespace="account-b", clock=lambda: now[0])
        try:
            cache_a.db.executemany(
                "INSERT INTO chat_mappings VALUES (?, ?, NULL, NULL, ?)",
                [(cache_a._key(f"oc_{index}"), str(index), index + 1) for index in range(2000)],
            )
            cache_a.db.commit()
            cache_b.db.execute(
                "INSERT INTO chat_mappings VALUES (?, ?, NULL, NULL, 0)",
                (cache_b._key("oc_b"), "9000"),
            )
            cache_b.db.commit()
            cache_a.put_chat("oc_new", {"feedId": "9999"})
            self.assertIsNotNone(cache_b.get_chat("oc_b"))
            prefix_a = cache_a._key("")
            self.assertEqual(cache_a.db.execute(
                "SELECT COUNT(*) FROM chat_mappings WHERE substr(open_chat_id, 1, ?) = ?",
                (len(prefix_a), prefix_a),
            ).fetchone()[0], 2000)

            now[0] = 10001
            cache_a.db.executemany(
                "INSERT INTO message_mappings VALUES (?, ?, NULL, ?)",
                [(cache_a._key(f"om_{index}"), str(index), index + 1) for index in range(10000)],
            )
            cache_a.db.commit()
            cache_b.db.execute(
                "INSERT INTO message_mappings VALUES (?, ?, NULL, 0)",
                (cache_b._key("om_b"), "9000"),
            )
            cache_b.db.commit()
            cache_a.put_message("om_new", "9999")
            self.assertEqual(cache_b.db.execute(
                "SELECT message_id FROM message_mappings WHERE open_message_id = ?",
                (cache_b._key("om_b"),),
            ).fetchone()[0], "9000")
            self.assertEqual(cache_a.db.execute(
                "SELECT COUNT(*) FROM message_mappings WHERE substr(open_message_id, 1, ?) = ?",
                (len(prefix_a), prefix_a),
            ).fetchone()[0], 10000)
        finally:
            cache_a.close()
            cache_b.close()

    def test_cross_worker_active_send_is_explicitly_in_progress(self):
        class BlockingBackend(FakeBackend):
            def __init__(self):
                super().__init__()
                self.started = threading.Event()
                self.release = threading.Event()

            def send_message(self, params):
                self.send_calls += 1
                self.started.set()
                self.release.wait(5)
                return {"messageId": "9100", "sentAt": 1764500000000}

        backend_a, backend_b = BlockingBackend(), FakeBackend()
        bridge_a = LarkAgentXBridge(self.config, backend=backend_a)
        bridge_b = LarkAgentXBridge(self.config, backend=backend_b)
        request = {"clientRequestId": "concurrent-request", "chatId": "123", "text": "hello"}
        thread_errors = []

        def run_first():
            try:
                bridge_a.send_message(request)
            except Exception as exc:
                thread_errors.append(exc)

        thread = threading.Thread(target=run_first)
        try:
            thread.start()
            self.assertTrue(backend_a.started.wait(2))
            with self.assertRaisesRegex(ValueError, "send_in_progress"):
                bridge_b.send_message(request)
            self.assertEqual(backend_b.send_calls, 0)
            with self.assertRaisesRegex(ValueError, "cache_busy"):
                bridge_b.cache.clear()
            backend_a.release.set()
            thread.join(5)
            self.assertFalse(thread.is_alive())
            self.assertEqual(thread_errors, [])
            self.assertEqual(bridge_b.send_message(request)["messageId"], "9100")
            self.assertEqual(backend_a.send_calls, 1)
        finally:
            backend_a.release.set()
            thread.join(5)
            bridge_a.close()
            bridge_b.close()

    def test_uncertain_send_retains_lease(self):
        class UncertainBackend(FakeBackend):
            def send_message(self, params):
                self.send_calls += 1
                raise BridgeError("unreachable", "unconfirmed network state", 503)

        backend_a, backend_b = UncertainBackend(), FakeBackend()
        bridge_a = LarkAgentXBridge(self.config, backend=backend_a)
        bridge_b = LarkAgentXBridge(self.config, backend=backend_b)
        request = {"clientRequestId": "uncertain-request", "chatId": "123", "text": "hello"}
        try:
            with self.assertRaises(BridgeError):
                bridge_a.send_message(request)
            with self.assertRaisesRegex(ValueError, "send_in_progress"):
                bridge_b.send_message(request)
            self.assertEqual(backend_b.send_calls, 0)
        finally:
            bridge_a.close()
            bridge_b.close()

    def test_expired_send_lease_can_be_taken_over(self):
        now = [1_000]
        cache = MappingCache(self.config["cache_path"], clock=lambda: now[0])
        cache.begin_send("lease-request", "same", "owner-a", lease_ms=10)
        with self.assertRaisesRegex(ValueError, "send_in_progress"):
            cache.begin_send("lease-request", "same", "owner-b", lease_ms=10)
        now[0] += 11
        cache.begin_send("lease-request", "same", "owner-b", lease_ms=10)
        cache.release_send("lease-request", "owner-b")
        cache.close()

    def test_read_only_dispatch_never_calls_mark_read(self):
        backend = FakeBackend()
        bridge = LarkAgentXBridge(self.config, backend=backend)
        try:
            bridge.dispatch("list_messages", {"chatId": "123", "limit": 20})
            self.assertEqual([call[0] for call in backend.read_calls], ["list_messages"])
            with self.assertRaises(BridgeError):
                bridge.dispatch("mark_read", {"chatId": "123"})
        finally:
            bridge.close()


class FakeRequest:
    def __init__(self, chat_id):
        self.chatId = chat_id
        self.cid = "random"


class ActualBackendTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.cache = MappingCache(str(Path(self.temp.name) / "cache.sqlite3"))

    def tearDown(self):
        self.cache.close()
        self.temp.cleanup()

    def _backend(self, envelope):
        def message_dict(raw, **_kwargs):
            return {
                "msg_id": raw.get("id"), "chat_id": raw.get("chatId", "123"),
                "create_time": raw.get("createTime"), "from_id": raw.get("fromId"),
                "position": raw.get("position", 1), "content": raw.get("text", ""),
            }
        compose = SimpleNamespace(message_request=lambda chat_id, **_kwargs: FakeRequest(chat_id))
        gateway = SimpleNamespace(resolve_type=lambda _name: object())
        media = SimpleNamespace(upload_file=lambda _auth, _path: {"key": "file-key", "name": "a.txt", "size": 1})
        backend = LarkxBackend({"cache_path": "unused", "account_id": "default"}, cache=self.cache)
        backend._modules = SimpleNamespace(compose=compose, gateway=gateway, media=media, decoders=SimpleNamespace(message_dict=message_dict))
        backend._auth = object()
        backend._call_envelope = envelope
        return backend

    def test_generic_cmd1_response_wire_packet_with_strict_cid_and_status(self):
        def response_bytes(cmd=1, status=0, cid="request-1", payload=b"payload"):
            return b"".join((
                _field(3, 0) + encode_varint(cmd),
                _field(4, 0) + encode_varint(status),
                _string_field(6, cid),
                _bytes_field(5, payload),
            ))

        def parse_packet(data):
            values = {field.number: field.value for field in iter_fields(data)}
            return SimpleNamespace(
                cmd=values.get(3, 0), status=values.get(4, 0),
                cid=(values.get(6) or b"").decode("utf-8"), payload=values.get(5) or b"",
            )

        gateway = SimpleNamespace(
            build_packet=lambda cmd, request_id, **_kwargs: SimpleNamespace(cmd=cmd, cid=request_id),
            response_to_dict=lambda _cls, payload: {"decoded": payload.decode("utf-8")},
        )
        backend = LarkxBackend({"cache_path": "unused", "account_id": "default"}, cache=self.cache)
        backend._modules = SimpleNamespace(
            gateway=gateway, packet=SimpleNamespace(FromString=parse_packet),
        )
        backend._client = SimpleNamespace(_gateway_post=lambda _packet: response_bytes())

        for command in (5, 64, 5922):
            self.assertEqual(backend._call_envelope(
                command, request_bytes=b"request", request_id="request-1",
            ), b"payload")
        self.assertEqual(backend._call_envelope(
            64, request_bytes=b"request", response_class=object(), request_id="request-1",
        ), {"decoded": "payload"})

        for raw, expected_code in (
            (response_bytes(cid="other"), "upstream_cid_mismatch"),
            (response_bytes(cid=""), "upstream_cid_mismatch"),
            (response_bytes(status=9), "upstream_error"),
            (response_bytes(cmd=2), "upstream_cmd_mismatch"),
        ):
            backend._client = SimpleNamespace(_gateway_post=lambda _packet, raw=raw: raw)
            with self.assertRaises(BridgeError) as raised:
                backend._call_envelope(64, request_bytes=b"request", request_id="request-1")
            self.assertEqual(raised.exception.code, expected_code)

    def test_stable_cid_and_partial_attachment_resume(self):
        calls = []
        fail_rich = [True]
        succeeded = [0]

        def envelope(_cmd, *, request_message, request_id, **_kwargs):
            calls.append((request_message.cid, request_id))
            if request_message.cid and len(calls) > 1 and fail_rich[0]:
                fail_rich[0] = False
                raise BridgeError("unreachable", "temporary", 503)
            succeeded[0] += 1
            return {"message": {"id": str(succeeded[0]), "chatId": "123", "createTime": 1764500000}}

        backend = self._backend(envelope)
        params = {
            "clientRequestId": "req-partial", "chatId": "123", "scope": "chat", "text": "body",
            "editorType": "simple", "mentions": [],
            "attachments": [{"kind": "file", "name": "a.txt", "mimeType": "text/plain", "dataBase64": "eA=="}],
        }
        # First attempt confirms file-0 and then fails rich-message.
        with self.assertRaises(BridgeError):
            backend.send_message(params)
        self.assertIsNotNone(self.cache.get_operation("req-partial", "file-0"))
        before = len(calls)
        result = backend.send_message(params)
        self.assertEqual(len(calls), before + 1, "confirmed file must not be sent again")
        self.assertEqual(result["extraMessageIds"], ["2"])
        self.assertEqual(len({call[0] for call in calls}), 2)
        self.assertEqual(len({call[1] for call in calls}), 2)

    def test_malformed_5922_payload_bisects_and_recovers(self):
        batches = []

        def call_raw(_cmd, payload):
            ids = [field.value for field in iter_fields(payload)]
            batches.append(ids)
            if len(ids) > 1:
                return b"\x0a\xff"
            if ids == [2]:
                entry = _field(1, 0) + encode_varint(2) + _string_field(2, "oc_target")
                return _field(1, 2) + encode_varint(len(entry)) + entry
            return b""

        backend = self._backend(lambda **_kwargs: {})
        backend._call_named = lambda _name, _data: {"chats": {}}
        backend._call_raw = call_raw
        found = backend._scan_chat_candidates(["1", "2"], "oc_target", self.cache)
        self.assertEqual(found["feedId"], "2")
        self.assertEqual(batches, [[1, 2], [1], [2]])

    def test_cmd43_list_messages_is_read_only_and_paginates_by_position(self):
        requests = []

        def call_named(name, data):
            requests.append((name, data))
            if name == "chats.PullChatsByIdsRequest":
                return {"chats": {"123": {"lastMessagePosition": 9}}}
            if name == "messages.PullMessagesByPositionsRequest":
                return {"messages": {"7": {"id": "1", "chatId": "123", "createTime": 1764500000, "text": "hello"}}}
            raise AssertionError(name)

        backend = self._backend(lambda **_kwargs: {})
        backend._call_named = call_named
        result = backend.list_messages({"chatId": "123", "limit": 1, "beforePosition": "9"})
        self.assertEqual(requests[0][0], "chats.PullChatsByIdsRequest")
        self.assertEqual(requests[1][0], "messages.PullMessagesByPositionsRequest")
        self.assertEqual(requests[1][1]["positions"], [8])
        self.assertEqual(result["messages"][0]["messageId"], "1")
        self.assertFalse(any("Read" in name or "mark" in name for name, _ in requests))


class WorkerProcessTests(unittest.TestCase):
    def test_isolated_json_rpc_and_secret_output_suppression(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            fake = root / "fake-larkx"
            (fake / "larkx").mkdir(parents=True)
            (fake / "larkx" / "__init__.py").write_text(
                "import sys\n__version__='2.1.0'\nprint('cookie=stdout-secret')\nprint('cookie=stderr-secret', file=sys.stderr)\n",
                encoding="utf-8",
            )
            env = {
                "PATH": os.environ.get("PATH", ""),
                "HOME": os.environ.get("HOME", ""),
                "LARKAGENTX_DIR": str(fake),
                "LARKAGENTX_CACHE_PATH": str(root / "cache.sqlite3"),
                "PYTHONDONTWRITEBYTECODE": "1",
            }
            process = subprocess.Popen(
                [sys.executable, "-I", str(PYTHON_SRC / "worker.py")],
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env,
            )
            try:
                requests = [
                    {"jsonrpc": "2.0", "id": "1", "method": "rpc.ping", "params": {}},
                    {"jsonrpc": "2.0", "id": "2", "method": "prerequisites", "params": {}},
                    {"jsonrpc": "2.0", "id": "3", "method": "clear_cache", "params": {}},
                ]
                stdout, stderr = process.communicate(
                    b"".join(json.dumps(request).encode("utf-8") + b"\n" for request in requests), timeout=10,
                )
                lines = [json.loads(line) for line in stdout.splitlines()]
                self.assertEqual(len(lines), 3)
                self.assertTrue(lines[0]["result"]["ok"])
                self.assertEqual(lines[1]["result"]["larkxVersion"], "2.1.0")
                self.assertTrue(lines[2]["result"]["ok"])
                self.assertNotIn(b"stdout-secret", stdout + stderr)
                self.assertNotIn(b"stderr-secret", stdout + stderr)
            finally:
                if process.poll() is None:
                    process.kill()
                    process.wait()


if __name__ == "__main__":
    unittest.main()
