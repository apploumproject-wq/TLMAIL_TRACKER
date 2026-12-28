"""Base SQLite locale pour l'état d'observation et la file d'attente hors-ligne.

Aucune colonne ne stocke de corps d'e-mail, de pièce jointe ou de sujet confidentiel.
Toutes les requêtes SQL utilisent des paramètres liés (`?`).
"""

from __future__ import annotations

import json
import sqlite3
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional

from .models import DetectedFolder, DetectedMailbox, ObservedMessageMeta
from .security import protect_secret, unprotect_secret


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


class LocalDatabase:
    """Couche d'accès SQLite locale avec mode WAL et intégrité référentielle."""

    def __init__(self, db_path: Path, *, allow_test_secret_fallback: bool = False) -> None:
        self.db_path = db_path
        self.allow_test_secret_fallback = allow_test_secret_fallback
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._conn = sqlite3.connect(str(self.db_path), timeout=30.0)
        self._conn.row_factory = sqlite3.Row
        self._conn.execute("PRAGMA journal_mode = WAL;")
        self._conn.execute("PRAGMA foreign_keys = ON;")
        self._conn.execute("PRAGMA busy_timeout = 5000;")
        self._init_schema()

    def close(self) -> None:
        self._conn.close()

    def _init_schema(self) -> None:
        self._conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS installation_state (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                installation_id TEXT NOT NULL,
                server_url TEXT NOT NULL,
                token_protected TEXT,
                enrollment_key_protected TEXT,
                last_config_sync_at TEXT,
                last_successful_sync_at TEXT,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS mailboxes (
                smtp_address TEXT PRIMARY KEY,
                store_id TEXT NOT NULL,
                store_name TEXT NOT NULL,
                store_type TEXT NOT NULL,
                is_available INTEGER NOT NULL DEFAULT 1,
                is_archive INTEGER NOT NULL DEFAULT 0,
                resolution_method TEXT NOT NULL,
                is_matched_on_server INTEGER NOT NULL DEFAULT 0,
                monitoring_enabled INTEGER NOT NULL DEFAULT 0,
                monitored_folders_json TEXT NOT NULL DEFAULT '[]',
                excluded_folders_json TEXT NOT NULL DEFAULT '[]',
                baseline_completed INTEGER NOT NULL DEFAULT 0,
                last_discovered_at TEXT,
                last_synced_at TEXT,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS folders (
                mailbox_email TEXT NOT NULL,
                full_path TEXT NOT NULL,
                external_folder_id TEXT NOT NULL,
                parent_folder_id TEXT,
                name TEXT NOT NULL,
                current_message_count INTEGER NOT NULL DEFAULT 0,
                is_monitored INTEGER NOT NULL DEFAULT 0,
                is_technical_or_archive INTEGER NOT NULL DEFAULT 0,
                updated_at TEXT NOT NULL,
                PRIMARY KEY (mailbox_email, full_path)
            );

            CREATE TABLE IF NOT EXISTS observed_messages (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                mailbox_email TEXT NOT NULL,
                internet_message_id TEXT,
                pr_search_key TEXT,
                entry_id TEXT,
                store_id TEXT,
                fingerprint TEXT NOT NULL,
                current_folder_path TEXT NOT NULL,
                received_at TEXT,
                sender_email TEXT,
                subject TEXT,
                first_seen_at TEXT NOT NULL,
                last_seen_at TEXT NOT NULL,
                is_present_last_scan INTEGER NOT NULL DEFAULT 1,
                UNIQUE (mailbox_email, fingerprint)
            );

            CREATE INDEX IF NOT EXISTS idx_obs_mailbox_inet
                ON observed_messages (mailbox_email, internet_message_id)
                WHERE internet_message_id IS NOT NULL;
            CREATE INDEX IF NOT EXISTS idx_obs_mailbox_search_key
                ON observed_messages (mailbox_email, pr_search_key)
                WHERE pr_search_key IS NOT NULL;
            CREATE INDEX IF NOT EXISTS idx_obs_mailbox_entry
                ON observed_messages (mailbox_email, entry_id)
                WHERE entry_id IS NOT NULL;
            CREATE INDEX IF NOT EXISTS idx_obs_mailbox_folder
                ON observed_messages (mailbox_email, current_folder_path);

            CREATE TABLE IF NOT EXISTS metadata_backfill_state (
                mailbox_email TEXT PRIMARY KEY,
                completed_at TEXT NOT NULL,
                version INTEGER NOT NULL DEFAULT 1
            );

            CREATE TABLE IF NOT EXISTS pending_batches (
                idempotency_key TEXT PRIMARY KEY,
                batch_type TEXT NOT NULL, -- discovery | sync
                mailbox_email TEXT,
                payload_json TEXT NOT NULL,
                attempts INTEGER NOT NULL DEFAULT 0,
                last_error TEXT,
                created_at TEXT NOT NULL,
                next_retry_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS sync_log (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                occurred_at TEXT NOT NULL,
                operation TEXT NOT NULL,
                status TEXT NOT NULL,
                detail TEXT
            );
            """
        )
        observed_columns = {row["name"] for row in self._conn.execute("PRAGMA table_info(observed_messages)")}
        if "sender_email" not in observed_columns:
            self._conn.execute("ALTER TABLE observed_messages ADD COLUMN sender_email TEXT")
        if "subject" not in observed_columns:
            self._conn.execute("ALTER TABLE observed_messages ADD COLUMN subject TEXT")
        backfill_columns = {row["name"] for row in self._conn.execute("PRAGMA table_info(metadata_backfill_state)")}
        if "version" not in backfill_columns:
            self._conn.execute("ALTER TABLE metadata_backfill_state ADD COLUMN version INTEGER NOT NULL DEFAULT 1")
        self._conn.commit()

    # ------------------------------------------------------------------
    # État d'installation & secrets protégés (Windows DPAPI)
    # ------------------------------------------------------------------
    def ensure_installation(self, installation_id: str, server_url: str) -> None:
        now = _utc_now_iso()
        row = self._conn.execute("SELECT id FROM installation_state WHERE id = 1").fetchone()
        if row is None:
            self._conn.execute(
                """
                INSERT INTO installation_state (id, installation_id, server_url, updated_at)
                VALUES (1, ?, ?, ?)
                """,
                (installation_id, server_url, now),
            )
        else:
            self._conn.execute(
                """
                UPDATE installation_state
                SET installation_id = ?, server_url = ?, updated_at = ?
                WHERE id = 1
                """,
                (installation_id, server_url, now),
            )
        self._conn.commit()

    def save_agent_token(self, token: str) -> None:
        protected = protect_secret(token, allow_test_fallback=self.allow_test_secret_fallback)
        self._conn.execute(
            "UPDATE installation_state SET token_protected = ?, updated_at = ? WHERE id = 1",
            (protected, _utc_now_iso()),
        )
        self._conn.commit()

    def get_agent_token(self) -> Optional[str]:
        row = self._conn.execute(
            "SELECT token_protected FROM installation_state WHERE id = 1"
        ).fetchone()
        if not row or not row["token_protected"]:
            return None
        return unprotect_secret(
            row["token_protected"],
            allow_test_fallback=self.allow_test_secret_fallback,
        )

    def clear_agent_token(self) -> None:
        self._conn.execute(
            "UPDATE installation_state SET token_protected = NULL, updated_at = ? WHERE id = 1",
            (_utc_now_iso(),),
        )
        self._conn.commit()

    def save_enrollment_key(self, key: str) -> None:
        protected = protect_secret(key, allow_test_fallback=self.allow_test_secret_fallback)
        self._conn.execute(
            "UPDATE installation_state SET enrollment_key_protected = ?, updated_at = ? WHERE id = 1",
            (protected, _utc_now_iso()),
        )
        self._conn.commit()

    def get_enrollment_key(self) -> Optional[str]:
        row = self._conn.execute(
            "SELECT enrollment_key_protected FROM installation_state WHERE id = 1"
        ).fetchone()
        if not row or not row["enrollment_key_protected"]:
            return None
        return unprotect_secret(
            row["enrollment_key_protected"],
            allow_test_fallback=self.allow_test_secret_fallback,
        )

    def mark_config_synced(self, synced_at: Optional[str] = None) -> None:
        ts = synced_at or _utc_now_iso()
        self._conn.execute(
            "UPDATE installation_state SET last_config_sync_at = ?, updated_at = ? WHERE id = 1",
            (ts, _utc_now_iso()),
        )
        self._conn.commit()

    def mark_successful_sync(self, synced_at: Optional[str] = None) -> None:
        ts = synced_at or _utc_now_iso()
        self._conn.execute(
            "UPDATE installation_state SET last_successful_sync_at = ?, updated_at = ? WHERE id = 1",
            (ts, _utc_now_iso()),
        )
        self._conn.commit()

    def get_last_successful_sync(self) -> Optional[str]:
        row = self._conn.execute(
            "SELECT last_successful_sync_at FROM installation_state WHERE id = 1"
        ).fetchone()
        return row["last_successful_sync_at"] if row else None

    # ------------------------------------------------------------------
    # Boîtes mail & dossiers détectés
    # ------------------------------------------------------------------
    def upsert_detected_mailboxes(self, mailboxes: list[DetectedMailbox]) -> None:
        now = _utc_now_iso()
        with self._conn:
            for mb in mailboxes:
                if not mb.smtp_address:
                    continue
                email = mb.smtp_address.strip().lower()
                self._conn.execute(
                    """
                    INSERT INTO mailboxes (
                        smtp_address, store_id, store_name, store_type,
                        is_available, is_archive, resolution_method,
                        last_discovered_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(smtp_address) DO UPDATE SET
                        store_id = excluded.store_id,
                        store_name = excluded.store_name,
                        store_type = excluded.store_type,
                        is_available = excluded.is_available,
                        is_archive = excluded.is_archive,
                        resolution_method = excluded.resolution_method,
                        last_discovered_at = excluded.last_discovered_at,
                        updated_at = excluded.updated_at
                    """,
                    (
                        email,
                        mb.store_id,
                        mb.store_name,
                        mb.store_type,
                        1 if mb.is_available else 0,
                        1 if mb.is_archive else 0,
                        mb.resolution_method,
                        now,
                        now,
                    ),
                )

    def apply_server_mailbox_config(
        self,
        email: str,
        *,
        monitoring_enabled: bool,
        monitored_folders: list[str],
        excluded_folders: list[str],
    ) -> None:
        now = _utc_now_iso()
        low = email.strip().lower()
        with self._conn:
            self._conn.execute(
                """
                UPDATE mailboxes
                SET is_matched_on_server = 1,
                    monitoring_enabled = ?,
                    monitored_folders_json = ?,
                    excluded_folders_json = ?,
                    updated_at = ?
                WHERE smtp_address = ?
                """,
                (
                    1 if monitoring_enabled else 0,
                    json.dumps(monitored_folders, ensure_ascii=False),
                    json.dumps(excluded_folders, ensure_ascii=False),
                    now,
                    low,
                ),
            )
            monitored_set = {p.strip().lower() for p in monitored_folders}
            rows = self._conn.execute(
                "SELECT full_path FROM folders WHERE mailbox_email = ?",
                (low,),
            ).fetchall()
            for r in rows:
                is_mon = 1 if r["full_path"].strip().lower() in monitored_set else 0
                self._conn.execute(
                    "UPDATE folders SET is_monitored = ?, updated_at = ? WHERE mailbox_email = ? AND full_path = ?",
                    (is_mon, now, low, r["full_path"]),
                )

    def is_baseline_completed(self, mailbox_email: str) -> bool:
        row = self._conn.execute(
            "SELECT baseline_completed FROM mailboxes WHERE smtp_address = ?",
            (mailbox_email.strip().lower(),),
        ).fetchone()
        return bool(row and row["baseline_completed"])

    def get_baseline_completed_at(self, mailbox_email: str) -> Optional[str]:
        """Retourne l'horodatage de la première baseline, stable entre les synchronisations."""
        row = self._conn.execute(
            "SELECT last_synced_at FROM mailboxes WHERE smtp_address = ? AND baseline_completed = 1",
            (mailbox_email.strip().lower(),),
        ).fetchone()
        return row["last_synced_at"] if row else None

    def get_cached_mailbox_config(self, mailbox_email: str) -> Optional[tuple[bool, list[str]]]:
        row = self._conn.execute(
            "SELECT monitoring_enabled, monitored_folders_json FROM mailboxes WHERE smtp_address = ?",
            (mailbox_email.strip().lower(),),
        ).fetchone()
        if not row:
            return None
        folders = json.loads(row["monitored_folders_json"] or "[]")
        return bool(row["monitoring_enabled"]), [str(p) for p in folders]

    def get_cached_mailbox_config_details(self, mailbox_email: str) -> Optional[tuple[bool, list[str], list[str]]]:
        """Retourne la configuration de surveillance locale, y compris les exclusions."""
        row = self._conn.execute(
            "SELECT monitoring_enabled, monitored_folders_json, excluded_folders_json "
            "FROM mailboxes WHERE smtp_address = ?",
            (mailbox_email.strip().lower(),),
        ).fetchone()
        if not row:
            return None
        monitored = json.loads(row["monitored_folders_json"] or "[]")
        excluded = json.loads(row["excluded_folders_json"] or "[]")
        return (
            bool(row["monitoring_enabled"]),
            [str(p) for p in monitored],
            [str(p) for p in excluded],
        )

    def is_metadata_backfill_completed(self, mailbox_email: str, version: int = 2) -> bool:
        row = self._conn.execute(
            "SELECT version FROM metadata_backfill_state WHERE mailbox_email = ?",
            (mailbox_email.strip().lower(),),
        ).fetchone()
        return bool(row and int(row["version"] or 1) >= version)

    def mark_metadata_backfill_completed(
        self, mailbox_email: str, completed_at: str, version: int = 2
    ) -> None:
        self._conn.execute(
            """
            INSERT INTO metadata_backfill_state (mailbox_email, completed_at, version)
            VALUES (?, ?, ?)
            ON CONFLICT(mailbox_email) DO UPDATE SET
                completed_at = excluded.completed_at,
                version = MAX(metadata_backfill_state.version, excluded.version)
            """,
            (mailbox_email.strip().lower(), completed_at, version),
        )
        self._conn.commit()

    def mark_baseline_completed(self, mailbox_email: str, synced_at: str) -> None:
        self._conn.execute(
            """
            UPDATE mailboxes
            SET baseline_completed = 1, last_synced_at = ?, updated_at = ?
            WHERE smtp_address = ?
            """,
            (synced_at, _utc_now_iso(), mailbox_email.strip().lower()),
        )
        self._conn.commit()

    def upsert_folders(self, mailbox_email: str, folders: list[DetectedFolder]) -> None:
        now = _utc_now_iso()
        low = mailbox_email.strip().lower()
        with self._conn:
            seen_paths = set()
            for f in folders:
                seen_paths.add(f.full_path)
                self._conn.execute(
                    """
                    INSERT INTO folders (
                        mailbox_email, full_path, external_folder_id, parent_folder_id,
                        name, current_message_count, is_technical_or_archive, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(mailbox_email, full_path) DO UPDATE SET
                        external_folder_id = excluded.external_folder_id,
                        parent_folder_id = excluded.parent_folder_id,
                        name = excluded.name,
                        current_message_count = excluded.current_message_count,
                        is_technical_or_archive = excluded.is_technical_or_archive,
                        updated_at = excluded.updated_at
                    """,
                    (
                        low,
                        f.full_path,
                        f.external_folder_id,
                        f.parent_folder_id,
                        f.name,
                        f.current_message_count,
                        1 if f.is_technical_or_archive else 0,
                        now,
                    ),
                )
            # Nettoie les dossiers supprimés ou renommés localement
            existing_rows = self._conn.execute(
                "SELECT full_path FROM folders WHERE mailbox_email = ?",
                (low,),
            ).fetchall()
            for r in existing_rows:
                if r["full_path"] not in seen_paths:
                    self._conn.execute(
                        "DELETE FROM folders WHERE mailbox_email = ? AND full_path = ?",
                        (low, r["full_path"]),
                    )

    def count_mailboxes(self) -> int:
        row = self._conn.execute("SELECT COUNT(*) AS cnt FROM mailboxes WHERE is_archive = 0").fetchone()
        return int(row["cnt"]) if row else 0

    def count_folders(self) -> int:
        row = self._conn.execute("SELECT COUNT(*) AS cnt FROM folders").fetchone()
        return int(row["cnt"]) if row else 0

    # ------------------------------------------------------------------
    # Observations de messages (métadonnées uniquement)
    # ------------------------------------------------------------------
    def load_observed_messages(self, mailbox_email: str) -> list[dict]:
        rows = self._conn.execute(
            """
            SELECT id, mailbox_email, internet_message_id, pr_search_key, entry_id,
                   store_id, fingerprint, current_folder_path, received_at,
                   sender_email, subject, first_seen_at, last_seen_at, is_present_last_scan
            FROM observed_messages
            WHERE mailbox_email = ?
            """,
            (mailbox_email.strip().lower(),),
        ).fetchall()
        return [dict(r) for r in rows]

    def apply_message_observations(
        self,
        mailbox_email: str,
        observations: list[ObservedMessageMeta],
        seen_at: str,
    ) -> None:
        """Persiste l'état observé des messages dans les dossiers surveillés."""
        low = mailbox_email.strip().lower()
        with self._conn:
            self._conn.execute(
                "UPDATE observed_messages SET is_present_last_scan = 0 WHERE mailbox_email = ?",
                (low,),
            )
            for msg in observations:
                existing = None
                if msg.internet_message_id:
                    existing = self._conn.execute(
                        """
                        SELECT id FROM observed_messages
                        WHERE mailbox_email = ? AND internet_message_id = ?
                        LIMIT 1
                        """,
                        (low, msg.internet_message_id),
                    ).fetchone()
                if existing is None and msg.pr_search_key:
                    existing = self._conn.execute(
                        """
                        SELECT id FROM observed_messages
                        WHERE mailbox_email = ? AND pr_search_key = ?
                        LIMIT 1
                        """,
                        (low, msg.pr_search_key),
                    ).fetchone()
                if existing is None and msg.entry_id:
                    existing = self._conn.execute(
                        """
                        SELECT id FROM observed_messages
                        WHERE mailbox_email = ? AND entry_id = ?
                        LIMIT 1
                        """,
                        (low, msg.entry_id),
                    ).fetchone()
                if existing is None:
                    existing = self._conn.execute(
                        """
                        SELECT id FROM observed_messages
                        WHERE mailbox_email = ? AND fingerprint = ?
                        LIMIT 1
                        """,
                        (low, msg.fingerprint),
                    ).fetchone()

                if existing is not None:
                    self._conn.execute(
                        """
                        UPDATE observed_messages
                        SET internet_message_id = COALESCE(?, internet_message_id),
                            pr_search_key = COALESCE(?, pr_search_key),
                            entry_id = COALESCE(?, entry_id),
                            store_id = COALESCE(?, store_id),
                            current_folder_path = ?,
                            received_at = COALESCE(?, received_at),
                            sender_email = COALESCE(?, sender_email),
                            subject = COALESCE(?, subject),
                            last_seen_at = ?,
                            is_present_last_scan = 1
                        WHERE id = ?
                        """,
                        (
                            msg.internet_message_id,
                            msg.pr_search_key,
                            msg.entry_id,
                            msg.store_id,
                            msg.folder_path,
                            msg.received_at,
                            msg.sender_email,
                            msg.subject,
                            seen_at,
                            existing["id"],
                        ),
                    )
                else:
                    self._conn.execute(
                        """
                        INSERT INTO observed_messages (
                            mailbox_email, internet_message_id, pr_search_key, entry_id,
                            store_id, fingerprint, current_folder_path, received_at,
                            sender_email, subject, first_seen_at, last_seen_at, is_present_last_scan
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
                        """,
                        (
                            low,
                            msg.internet_message_id,
                            msg.pr_search_key,
                            msg.entry_id,
                            msg.store_id,
                            msg.fingerprint,
                            msg.folder_path,
                            msg.received_at,
                            msg.sender_email,
                            msg.subject,
                            seen_at,
                            seen_at,
                        ),
                    )

    # ------------------------------------------------------------------
    # File d'attente hors-ligne (jamais supprimée avant ACK serveur)
    # ------------------------------------------------------------------
    def enqueue_batch(
        self,
        idempotency_key: str,
        batch_type: str,
        payload: dict,
        mailbox_email: Optional[str] = None,
    ) -> None:
        now = _utc_now_iso()
        serialized = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
        with self._conn:
            self._conn.execute(
                """
                INSERT OR IGNORE INTO pending_batches (
                    idempotency_key, batch_type, mailbox_email,
                    payload_json, attempts, created_at, next_retry_at
                ) VALUES (?, ?, ?, ?, 0, ?, ?)
                """,
                (idempotency_key, batch_type, mailbox_email, serialized, now, now),
            )

    def list_due_batches(self, limit: int = 50, now_iso: Optional[str] = None) -> list[dict]:
        now = now_iso or _utc_now_iso()
        rows = self._conn.execute(
            """
            SELECT idempotency_key, batch_type, mailbox_email, payload_json, attempts, created_at
            FROM pending_batches
            WHERE next_retry_at <= ?
            ORDER BY created_at ASC
            LIMIT ?
            """,
            (now, limit),
        ).fetchall()
        return [dict(r) for r in rows]

    def mark_batch_acknowledged(self, idempotency_key: str) -> None:
        with self._conn:
            self._conn.execute(
                "DELETE FROM pending_batches WHERE idempotency_key = ?",
                (idempotency_key,),
            )

    def mark_batch_failed(
        self,
        idempotency_key: str,
        error_message: str,
        next_retry_at: str,
    ) -> None:
        with self._conn:
            self._conn.execute(
                """
                UPDATE pending_batches
                SET attempts = attempts + 1,
                    last_error = ?,
                    next_retry_at = ?
                WHERE idempotency_key = ?
                """,
                (error_message[:500], next_retry_at, idempotency_key),
            )

    def count_pending_batches(self) -> int:
        row = self._conn.execute("SELECT COUNT(*) AS cnt FROM pending_batches").fetchone()
        return int(row["cnt"]) if row else 0

    def record_sync_event(self, operation: str, status: str, detail: str = "") -> None:
        with self._conn:
            self._conn.execute(
                "INSERT INTO sync_log (occurred_at, operation, status, detail) VALUES (?, ?, ?, ?)",
                (_utc_now_iso(), operation, status, detail[:500]),
            )
            # Garde uniquement les 500 dernières lignes locales
            self._conn.execute(
                """
                DELETE FROM sync_log
                WHERE id NOT IN (SELECT id FROM sync_log ORDER BY id DESC LIMIT 500)
                """
            )
