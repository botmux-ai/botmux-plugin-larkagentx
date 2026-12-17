from __future__ import annotations

import json
import os
import sqlite3
import time
from pathlib import Path
from typing import Any, Callable


SEND_LEASE_MS = 120_000


class MappingCache:
    """Plugin-owned, account-namespaced SQLite state; never opens larkx DBs."""

    def __init__(
        self,
        path: str,
        namespace: str = "default",
        clock: Callable[[], int] | None = None,
    ):
        self.path = str(Path(path).expanduser().resolve())
        self.namespace = namespace
        self.now_ms = clock or (lambda: int(time.time() * 1000))
        parent = Path(self.path).parent
        parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        try:
            os.chmod(parent, 0o700)
        except OSError:
            pass
        self.db = sqlite3.connect(self.path, timeout=5.0, check_same_thread=False)
        self.db.execute("PRAGMA journal_mode=WAL")
        self.db.execute("PRAGMA synchronous=NORMAL")
        self.db.executescript(
            """
            CREATE TABLE IF NOT EXISTS chat_mappings (
                open_chat_id TEXT PRIMARY KEY,
                feed_id TEXT NOT NULL,
                chat_type TEXT,
                is_p2p INTEGER,
                updated_at INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS message_mappings (
                open_message_id TEXT PRIMARY KEY,
                message_id TEXT NOT NULL,
                feed_id TEXT,
                updated_at INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS idempotency (
                client_request_id TEXT PRIMARY KEY,
                fingerprint TEXT NOT NULL,
                response TEXT NOT NULL,
                updated_at INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS send_requests (
                client_request_id TEXT PRIMARY KEY,
                fingerprint TEXT NOT NULL,
                owner TEXT NOT NULL,
                lease_until INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS send_operations (
                client_request_id TEXT NOT NULL,
                operation TEXT NOT NULL,
                response TEXT NOT NULL,
                updated_at INTEGER NOT NULL,
                PRIMARY KEY (client_request_id, operation)
            );
            """
        )
        self.db.commit()
        try:
            os.chmod(self.path, 0o600)
        except OSError:
            pass

    def _key(self, value: str) -> str:
        return f"{self.namespace}\x1f{value}"

    def close(self) -> None:
        self.db.close()

    def get_chat(self, open_chat_id: str) -> dict[str, Any] | None:
        row = self.db.execute(
            "SELECT feed_id, chat_type, is_p2p FROM chat_mappings WHERE open_chat_id = ?",
            (self._key(open_chat_id),),
        ).fetchone()
        if not row or not str(row[0]).isdigit():
            return None
        return {
            "feedId": str(row[0]),
            "openChatId": open_chat_id,
            **({"chatType": row[1]} if row[1] else {}),
            **({"isP2p": bool(row[2])} if row[2] is not None else {}),
        }

    def put_chat(self, open_chat_id: str, info: dict[str, Any]) -> None:
        feed_id = str(info.get("feedId", ""))
        if not open_chat_id.startswith("oc_") or not feed_id.isdigit():
            return
        self.db.execute(
            "INSERT OR REPLACE INTO chat_mappings VALUES (?, ?, ?, ?, ?)",
            (
                self._key(open_chat_id), feed_id, info.get("chatType"),
                None if info.get("isP2p") is None else int(bool(info.get("isP2p"))), self.now_ms(),
            ),
        )
        prefix = self._key("")
        self.db.execute(
            "DELETE FROM chat_mappings WHERE substr(open_chat_id, 1, ?) = ? "
            "AND open_chat_id NOT IN "
            "(SELECT open_chat_id FROM chat_mappings WHERE substr(open_chat_id, 1, ?) = ? "
            "ORDER BY updated_at DESC LIMIT 2000)",
            (len(prefix), prefix, len(prefix), prefix),
        )
        self.db.commit()

    def put_message(self, open_message_id: str, message_id: str, feed_id: str | None = None) -> None:
        if not open_message_id.startswith("om_") or not str(message_id).isdigit():
            return
        self.db.execute(
            "INSERT OR REPLACE INTO message_mappings VALUES (?, ?, ?, ?)",
            (self._key(open_message_id), str(message_id), feed_id, self.now_ms()),
        )
        prefix = self._key("")
        self.db.execute(
            "DELETE FROM message_mappings WHERE substr(open_message_id, 1, ?) = ? "
            "AND open_message_id NOT IN "
            "(SELECT open_message_id FROM message_mappings WHERE substr(open_message_id, 1, ?) = ? "
            "ORDER BY updated_at DESC LIMIT 10000)",
            (len(prefix), prefix, len(prefix), prefix),
        )
        self.db.commit()

    def get_idempotent(self, request_id: str, fingerprint: str) -> dict[str, Any] | None:
        row = self.db.execute(
            "SELECT fingerprint, response FROM idempotency WHERE client_request_id = ?",
            (self._key(request_id),),
        ).fetchone()
        if not row:
            return None
        if row[0] != fingerprint:
            raise ValueError("idempotency_conflict")
        value = json.loads(row[1])
        if isinstance(value, dict):
            value["deduplicated"] = True
        return value

    def put_idempotent(self, request_id: str, fingerprint: str, response: dict[str, Any]) -> None:
        self.db.execute(
            "INSERT OR REPLACE INTO idempotency VALUES (?, ?, ?, ?)",
            (self._key(request_id), fingerprint, json.dumps(response, ensure_ascii=False), self.now_ms()),
        )
        self.db.execute(
            "DELETE FROM idempotency WHERE client_request_id NOT IN "
            "(SELECT client_request_id FROM idempotency ORDER BY updated_at DESC LIMIT 2000)"
        )
        self.db.commit()

    def begin_send(self, request_id: str, fingerprint: str, owner: str, lease_ms: int = SEND_LEASE_MS) -> None:
        """Atomically reserve a namespaced logical send across worker processes.

        Active same-fingerprint callers get an explicit in-progress error rather
        than entering the upstream concurrently. Expired reservations may be
        taken over; completed operations remain available for bounded recovery.
        """
        key = self._key(request_id)
        now = self.now_ms()
        self.db.execute("BEGIN IMMEDIATE")
        try:
            row = self.db.execute(
                "SELECT fingerprint, owner, lease_until FROM send_requests WHERE client_request_id = ?",
                (key,),
            ).fetchone()
            if row and row[0] != fingerprint:
                raise ValueError("idempotency_conflict")
            if row and int(row[2]) > now:
                raise ValueError("send_in_progress")
            self.db.execute(
                "INSERT OR REPLACE INTO send_requests VALUES (?, ?, ?, ?, ?)",
                (key, fingerprint, owner, now + lease_ms, now),
            )
            self.db.execute(
                "DELETE FROM send_operations WHERE client_request_id NOT IN "
                "(SELECT client_request_id FROM send_requests) "
                "AND client_request_id NOT IN "
                "(SELECT client_request_id FROM send_requests ORDER BY updated_at DESC LIMIT 2000)"
            )
            self.db.execute(
                "DELETE FROM send_requests WHERE owner = '' AND lease_until <= ? AND client_request_id NOT IN "
                "(SELECT client_request_id FROM send_requests ORDER BY updated_at DESC LIMIT 2000)",
                (now,),
            )
            self.db.commit()
        except Exception:
            self.db.rollback()
            raise

    def release_send(self, request_id: str, owner: str) -> None:
        self.db.execute(
            "UPDATE send_requests SET owner = '', lease_until = 0, updated_at = ? "
            "WHERE client_request_id = ? AND owner = ?",
            (self.now_ms(), self._key(request_id), owner),
        )
        self.db.commit()

    def defer_send(self, request_id: str, owner: str) -> None:
        """Release ownership but retain the existing lease for an uncertain send."""
        self.db.execute(
            "UPDATE send_requests SET owner = '' WHERE client_request_id = ? AND owner = ?",
            (self._key(request_id), owner),
        )
        self.db.commit()

    def finish_send(self, request_id: str, owner: str) -> None:
        self.db.execute(
            "DELETE FROM send_requests WHERE client_request_id = ? AND owner = ?",
            (self._key(request_id), owner),
        )
        self.db.commit()

    def get_operation(self, request_id: str, operation: str) -> dict[str, Any] | None:
        row = self.db.execute(
            "SELECT response FROM send_operations WHERE client_request_id = ? AND operation = ?",
            (self._key(request_id), operation),
        ).fetchone()
        return json.loads(row[0]) if row else None

    def put_operation(self, request_id: str, operation: str, response: dict[str, Any]) -> None:
        self.db.execute(
            "INSERT OR REPLACE INTO send_operations VALUES (?, ?, ?, ?)",
            (self._key(request_id), operation, json.dumps(response, ensure_ascii=False), self.now_ms()),
        )
        self.db.execute(
            "DELETE FROM send_operations WHERE client_request_id NOT IN "
            "(SELECT client_request_id FROM send_requests) "
            "AND rowid NOT IN "
            "(SELECT rowid FROM send_operations ORDER BY updated_at DESC LIMIT 10000)"
        )
        self.db.commit()

    def clear(self) -> None:
        self.db.execute("BEGIN IMMEDIATE")
        try:
            active = self.db.execute(
                "SELECT 1 FROM send_requests WHERE lease_until > ? LIMIT 1",
                (self.now_ms(),),
            ).fetchone()
            if active:
                raise ValueError("cache_busy")
            for table in ("chat_mappings", "message_mappings", "idempotency", "send_requests", "send_operations"):
                self.db.execute(f"DELETE FROM {table}")
            self.db.commit()
        except Exception:
            self.db.rollback()
            raise
