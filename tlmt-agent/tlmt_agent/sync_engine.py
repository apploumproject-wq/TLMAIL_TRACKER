"""Orchestrateur de synchronisation de TLMT Windows Agent.

Principes clés :
- Exécution séquentielle (compatible COM STA mono-thread).
- Enregistrement en file d'attente SQLite AVANT tout envoi réseau.
- Aucune suppression locale avant confirmation HTTP 200/202 de TLMail Tracking.
- Lots découpés proprement avec clés d'idempotence déterministes.
"""

from __future__ import annotations

import getpass
import hashlib
import logging
import socket
import uuid
from datetime import datetime, timedelta, timezone
from typing import Callable, Optional

from . import __version__
from .api_client import ApiError, TLMailApiClient
from .config import AgentConfig, is_excluded_by_default
from .local_db import LocalDatabase
from .models import AgentSnapshot, DetectedFolder, DetectedMailbox, ServerConfig
from .outlook_reader import OutlookBackend, OutlookUnavailableError
from .reconciliation import reconcile_mailbox_scan


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


def _utc_iso(dt: Optional[datetime] = None) -> str:
    target = dt or _utc_now()
    return target.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def _make_idempotency_key(prefix: str, seed: str) -> str:
    digest = hashlib.sha256(seed.encode("utf-8")).hexdigest()[:24]
    return f"{prefix}-{digest}"[:150]


def _chunk_list(items: list[dict], size: int) -> list[list[dict]]:
    if not items:
        return []
    return [items[i : i + size] for i in range(0, len(items), size)]


class SyncEngine:
    """Coordonne découverte Outlook, réconciliation locale et envoi vers TLMail Tracking."""

    def __init__(
        self,
        *,
        config: AgentConfig,
        db: LocalDatabase,
        api: TLMailApiClient,
        outlook: OutlookBackend,
        logger: Optional[logging.Logger] = None,
        on_snapshot: Optional[Callable[[AgentSnapshot], None]] = None,
    ) -> None:
        self.config = config
        self.db = db
        self.api = api
        self.outlook = outlook
        self.logger = logger or logging.getLogger("tlmt_agent.sync")
        self.on_snapshot = on_snapshot
        self.snapshot = AgentSnapshot()
        self.db.ensure_installation(config.installation_id, config.server_url)
        self._refresh_counts()

    def _emit_snapshot(self) -> None:
        self._refresh_counts()
        if self.on_snapshot is not None:
            self.on_snapshot(AgentSnapshot(**self.snapshot.__dict__))

    def _refresh_counts(self) -> None:
        self.snapshot.detected_mailboxes = self.db.count_mailboxes()
        self.snapshot.detected_folders = self.db.count_folders()
        self.snapshot.pending_events = self.db.count_pending_batches()
        self.snapshot.last_sync_at = self.db.get_last_successful_sync()

    # ------------------------------------------------------------------
    # Connexion & enrôlement
    # ------------------------------------------------------------------
    def test_connection(self) -> tuple[bool, str]:
        """Vérifie l'accessibilité du serveur et la validité du jeton s'il existe."""
        try:
            health = self.api.check_health()
            if health.get("status") != "ok":
                self.snapshot.server_status = "Réponse inattendue"
                self._emit_snapshot()
                return False, "Le serveur n'a pas renvoyé un statut opérationnel."

            token = self.db.get_agent_token()
            if token:
                status_info = self.api.get_status(token)
                agent = status_info.get("agent") or {}
                self.snapshot.server_status = "Connecté (authentifié)"
                self._emit_snapshot()
                return True, f"Connexion réussie ({agent.get('displayName') or self.config.display_name})."

            self.snapshot.server_status = "Joignable (non enregistré)"
            self._emit_snapshot()
            return True, "Serveur joignable. L'agent sera enregistré lors de la première synchronisation."
        except ApiError as exc:
            self.snapshot.server_status = "Hors ligne"
            self.snapshot.last_error = str(exc)
            self._emit_snapshot()
            return False, str(exc)

    def ensure_registered(self, *, enrollment_key: Optional[str] = None) -> str:
        """Retourne le jeton existant (DPAPI) ou enregistre l'installation auprès du site."""
        existing = self.db.get_agent_token()
        if existing:
            return existing

        outlook_version: Optional[str] = None
        try:
            outlook_version = self.outlook.get_outlook_version()
            self.snapshot.outlook_status = outlook_version or "Disponible"
        except OutlookUnavailableError as exc:
            self.snapshot.outlook_status = "Indisponible"
            self.logger.warning("Outlook indisponible pendant l'enrôlement : %s", exc)

        key = enrollment_key if enrollment_key is not None else self.db.get_enrollment_key()
        resp = self.api.register(
            hostname=socket.gethostname(),
            display_name=self.config.display_name,
            windows_user=getpass.getuser(),
            outlook_version=outlook_version,
            agent_version=__version__,
            enrollment_key=key,
        )
        token = str(resp.get("token") or "").strip()
        if not token:
            raise ApiError("Le serveur n'a pas renvoyé de jeton d'agent.")

        self.db.save_agent_token(token)
        if enrollment_key:
            self.db.save_enrollment_key(enrollment_key)
        self.db.record_sync_event("register", "ok", "Agent enregistré auprès de TLMail Tracking.")
        self.logger.info("Agent enregistré auprès de %s.", self.config.server_url)
        self.snapshot.server_status = "Connecté (authentifié)"
        self._emit_snapshot()
        return token

    # ------------------------------------------------------------------
    # Détection Outlook (boîtes et dossiers)
    # ------------------------------------------------------------------
    def detect_mailboxes(self) -> list[DetectedMailbox]:
        try:
            version = self.outlook.get_outlook_version()
            self.snapshot.outlook_status = version or "Disponible"
            mailboxes = self.outlook.list_mailboxes(
                include_archives=self.config.process_online_archives
            )
            self.db.upsert_detected_mailboxes(mailboxes)
            self.db.record_sync_event("detect_mailboxes", "ok", f"{len(mailboxes)} magasin(s) détecté(s).")
            self.logger.info("%d boîte(s) Outlook détectée(s).", len(mailboxes))
            self._emit_snapshot()
            return mailboxes
        except OutlookUnavailableError as exc:
            self.snapshot.outlook_status = "Indisponible"
            self.snapshot.last_error = str(exc)
            self.db.record_sync_event("detect_mailboxes", "error", str(exc))
            self.logger.error("Détection Outlook impossible : %s", exc)
            self._emit_snapshot()
            raise

    def discover_folders(
        self,
        mailboxes: Optional[list[DetectedMailbox]] = None,
        *,
        send_to_server: bool = False,
    ) -> dict[str, list[DetectedFolder]]:
        target_mailboxes = mailboxes if mailboxes is not None else self.detect_mailboxes()
        by_email: dict[str, list[DetectedFolder]] = {}
        discovery_payload: list[dict] = []

        for mb in target_mailboxes:
            if not mb.is_available or not mb.smtp_address:
                self.logger.warning(
                    "Magasin '%s' ignoré (disponible=%s, SMTP=%s).",
                    mb.store_name,
                    mb.is_available,
                    mb.smtp_address or "non résolu",
                )
                continue
            email = mb.smtp_address.strip().lower()
            folders = self.outlook.discover_folders(mb)
            self.db.upsert_folders(email, folders)
            by_email[email] = folders
            discovery_payload.append(
                {
                    "email": email,
                    "folders": [
                        {
                            "externalFolderId": f.external_folder_id[:300],
                            "parentFolderId": f.parent_folder_id[:300] if f.parent_folder_id else None,
                            "fullPath": f.full_path[:600],
                            "name": f.name[:200],
                            "currentMessageCount": max(0, int(f.current_message_count)),
                        }
                        for f in folders
                    ],
                }
            )

        if send_to_server and discovery_payload:
            idem_key = _make_idempotency_key("disc", f"{_utc_iso()}|{uuid.uuid4()}")
            self.db.enqueue_batch(idem_key, "discovery", {"mailboxes": discovery_payload})
            self.flush_pending_batches()

        self.db.record_sync_event(
            "discover_folders",
            "ok",
            f"{sum(len(v) for v in by_email.values())} dossier(s) découvert(s) sur {len(by_email)} boîte(s).",
        )
        self._emit_snapshot()
        return by_email

    # ------------------------------------------------------------------
    # Envoi de la file locale avec reprise après coupure réseau
    # ------------------------------------------------------------------
    def flush_pending_batches(self, *, token: Optional[str] = None, force_all: bool = False) -> tuple[int, int]:
        """Envoie les lots en attente ; ne les supprime qu'après ACK HTTP 200/202."""
        active_token = token or self.db.get_agent_token()
        if not active_token:
            return 0, self.db.count_pending_batches()

        now = _utc_now()
        due_iso = "9999-12-31T23:59:59Z" if force_all else _utc_iso(now)
        due = self.db.list_due_batches(limit=50, now_iso=due_iso)
        sent_ok = 0
        failed = 0

        for row in due:
            idem_key = row["idempotency_key"]
            batch_type = row["batch_type"]
            attempts = int(row["attempts"])
            try:
                import json

                payload = json.loads(row["payload_json"])
                if batch_type == "discovery":
                    # Les inventaires Outlook peuvent contenir des centaines de dossiers.
                    # Le serveur D1 traite chaque dossier de façon séquentielle : fractionner
                    # les anciens lots également, sans perdre leur ACK SQLite global.
                    for mailbox in payload.get("mailboxes", []):
                        folders = mailbox.get("folders", [])
                        folder_chunks = _chunk_list(folders, 10) or [[]]
                        for folder_chunk in folder_chunks:
                            self.api.send_discovery(
                                active_token,
                                [{**mailbox, "folders": folder_chunk}],
                            )
                else:
                    # Fractionne aussi les lots déjà présents dans SQLite (notamment
                    # le backfill initial), pas seulement les nouveaux lots créés.
                    # Chaque sous-lot possède une clé stable : en cas de timeout après
                    # un ACK partiel, les répétitions sont dédupliquées côté serveur.
                    message_fields = (
                        "newMessages",
                        "movedMessages",
                        "presentMessages",
                        "missingMessages",
                    )
                    chunks = {
                        field: _chunk_list(payload.get(field, []), 50)
                        for field in message_fields
                    }
                    part_count = max(1, *(len(parts) for parts in chunks.values()))
                    for part_index in range(part_count):
                        part_payload = dict(payload)
                        part_payload["idempotencyKey"] = f"{idem_key}-part-{part_index + 1}"
                        for field, parts in chunks.items():
                            part_payload[field] = parts[part_index] if part_index < len(parts) else []
                        if part_index:
                            part_payload["folders"] = []
                        status_code, _ = self.api.send_sync(active_token, part_payload)
                        if status_code not in (200, 202):
                            raise ApiError(
                                f"Statut inattendu HTTP {status_code}",
                                status_code=status_code,
                                transient=True,
                            )
                self.db.mark_batch_acknowledged(idem_key)
                sent_ok += 1
                self.snapshot.server_status = "Connecté (authentifié)"
            except ApiError as exc:
                failed += 1
                delay = min(
                    self.config.retry_base_seconds * (2 ** min(attempts, 8)),
                    self.config.retry_max_seconds,
                )
                next_retry = _utc_iso(_utc_now() + timedelta(seconds=delay))
                self.db.mark_batch_failed(idem_key, str(exc), next_retry)
                self.snapshot.last_error = str(exc)
                if exc.transient:
                    self.snapshot.server_status = "Hors ligne (file d'attente active)"
                    self.logger.warning("Envoi différé (%s) : %s", idem_key, exc)
                    break
                self.logger.error("Lot rejeté par le serveur (%s) : %s", idem_key, exc)

        self._emit_snapshot()
        return sent_ok, failed

    # ------------------------------------------------------------------
    # Cycle complet de synchronisation
    # ------------------------------------------------------------------
    def _enqueue_plan_batches(self, mailbox_email: str, synced_at: str, plan_folders: list[dict], new_msgs: list[dict], moved_msgs: list[dict], present_msgs: list[dict], missing_msgs: list[dict]) -> int:
        max_items = self.config.max_items_per_sync_batch
        batches_created = 0

        new_chunks = _chunk_list(new_msgs, max_items)
        move_chunks = _chunk_list(moved_msgs, max_items)
        present_chunks = _chunk_list(present_msgs, max_items)
        missing_chunks = _chunk_list(missing_msgs, max_items)
        total_chunks = max(1, len(new_chunks), len(move_chunks), len(present_chunks), len(missing_chunks))

        for idx in range(total_chunks):
            chunk_seed = (
                f"{self.config.installation_id}|{mailbox_email}|{synced_at}|{idx}|"
                f"{len(new_msgs)}|{len(moved_msgs)}|{len(present_msgs)}|{len(missing_msgs)}"
            )
            idem_key = _make_idempotency_key("sync", chunk_seed)
            payload = {
                "idempotencyKey": idem_key,
                "mailboxEmail": mailbox_email,
                "syncedAt": synced_at,
                "folders": plan_folders if idx == 0 else [],
                "newMessages": new_chunks[idx] if idx < len(new_chunks) else [],
                "movedMessages": move_chunks[idx] if idx < len(move_chunks) else [],
                "presentMessages": present_chunks[idx] if idx < len(present_chunks) else [],
                "missingMessages": missing_chunks[idx] if idx < len(missing_chunks) else [],
            }
            self.db.enqueue_batch(idem_key, "sync", payload, mailbox_email=mailbox_email)
            batches_created += 1

        return batches_created

    def run_sync_cycle(
        self,
        *,
        enrollment_key: Optional[str] = None,
        force_retry_pending: bool = True,
        upload_to_server: bool = True,
    ) -> dict:
        """Scanne Outlook localement et, si demandé, transmet la file au serveur."""
        self.snapshot.agent_status = "Synchronisation en cours"
        self.snapshot.last_error = None
        self._emit_snapshot()

        summary = {
            "mailboxesDetected": 0,
            "foldersDiscovered": 0,
            "mailboxesSynced": 0,
            "messagesExamined": 0,
            "newMessages": 0,
            "movedMessages": 0,
            "batchesSent": 0,
            "pendingRemaining": 0,
            "offline": False,
        }

        try:
            # 1. Récupération de la configuration et envoi uniquement aux échéances prévues.
            server_config: Optional[ServerConfig] = None
            token: Optional[str] = None
            if upload_to_server:
                try:
                    token = self.ensure_registered(enrollment_key=enrollment_key)
                    self.flush_pending_batches(token=token, force_all=force_retry_pending)
                    server_config = self.api.get_config(token)
                    self.db.mark_config_synced(server_config.server_time)
                    self.snapshot.server_status = "Connecté (authentifié)"
                except ApiError as exc:
                    summary["offline"] = True
                    self.snapshot.last_error = str(exc)
                    self.snapshot.server_status = "Hors ligne (file d'attente active)"
                    self.logger.warning("Serveur injoignable, poursuite en mode hors-ligne : %s", exc)

            # 2. Détection Outlook (boîtes + dossiers)
            mailboxes = self.detect_mailboxes()
            summary["mailboxesDetected"] = len(mailboxes)
            discovered_by_email = self.discover_folders(mailboxes, send_to_server=bool(token))
            summary["foldersDiscovered"] = sum(len(v) for v in discovered_by_email.values())

            # 3. Mise à jour locale des dossiers surveillés si la config serveur est reçue
            if server_config is not None:
                for mb_cfg in server_config.mailboxes:
                    self.db.apply_server_mailbox_config(
                        mb_cfg.email,
                        monitoring_enabled=mb_cfg.monitoring_enabled,
                        monitored_folders=mb_cfg.monitored_folders,
                        excluded_folders=mb_cfg.excluded_folders,
                    )

            # 4. Scan des seuls dossiers surveillés par le serveur
            synced_at = _utc_iso()
            total_examined = 0
            for mb in mailboxes:
                if not mb.is_available or not mb.smtp_address:
                    continue
                email = mb.smtp_address.strip().lower()
                folders = discovered_by_email.get(email, [])

                if server_config is not None:
                    mb_cfg = server_config.find_mailbox(email)
                    if mb_cfg is None or not mb_cfg.monitoring_enabled:
                        continue
                    monitored_paths = {p.strip().lower() for p in mb_cfg.monitored_folders}
                    excluded_paths = {p.strip().lower() for p in mb_cfg.excluded_folders}
                    monitored_folders = [
                        f for f in folders
                        if f.full_path.strip().lower() in monitored_paths
                        and f.full_path.strip().lower() not in excluded_paths
                        and not f.is_technical_or_archive
                        and not is_excluded_by_default(f.full_path)
                    ]
                else:
                    # En mode hors-ligne, on réutilise strictement la dernière config serveur connue en SQLite
                    cached_cfg = self.db.get_cached_mailbox_config_details(email)
                    if cached_cfg is None or not cached_cfg[0]:
                        continue
                    monitored_paths = {p.strip().lower() for p in cached_cfg[1]}
                    excluded_paths = {p.strip().lower() for p in cached_cfg[2]}
                    monitored_folders = [
                        f for f in folders
                        if f.full_path.strip().lower() in monitored_paths
                        and f.full_path.strip().lower() not in excluded_paths
                        and not f.is_technical_or_archive
                        and not is_excluded_by_default(f.full_path)
                    ]

                if not monitored_folders:
                    continue

                current_messages = []
                for folder in monitored_folders:
                    current_messages.extend(
                        self.outlook.scan_folder_messages(
                            mb,
                            folder,
                            batch_size=self.config.batch_size,
                        )
                    )

                previous_rows = self.db.load_observed_messages(email)
                is_baseline = not self.db.is_baseline_completed(email)
                baseline_at = None if is_baseline else self.db.get_baseline_completed_at(email)
                metadata_backfill = not self.db.is_metadata_backfill_completed(email)
                plan = reconcile_mailbox_scan(
                    mailbox_email=email,
                    monitored_folders=monitored_folders,
                    previous_rows=previous_rows,
                    current_messages=current_messages,
                    detected_at=synced_at,
                    is_initial_baseline=is_baseline,
                    baseline_at=baseline_at,
                    metadata_backfill=metadata_backfill,
                )

                # Met en file d'attente AVANT de marquer la baseline comme terminée
                self._enqueue_plan_batches(
                    mailbox_email=email,
                    synced_at=synced_at,
                    plan_folders=plan.folders,
                    new_msgs=plan.new_messages,
                    moved_msgs=plan.moved_messages,
                    present_msgs=plan.present_messages,
                    missing_msgs=plan.missing_messages,
                )
                if metadata_backfill:
                    # Les lots sont persistés localement avant ce marqueur ; ils
                    # seront renvoyés automatiquement jusqu'à leur ACK serveur.
                    self.db.mark_metadata_backfill_completed(email, synced_at)
                self.db.apply_message_observations(email, plan.updated_observations, synced_at)
                if is_baseline:
                    self.db.mark_baseline_completed(email, synced_at)

                summary["mailboxesSynced"] += 1
                summary["newMessages"] += len(plan.new_messages)
                summary["movedMessages"] += len(plan.moved_messages)
                total_examined += plan.examined_count

            summary["messagesExamined"] = total_examined
            self.snapshot.examined_messages = total_examined

            # 5. Envoi des lots en attente (si connecté)
            if upload_to_server and token and not summary["offline"]:
                sent_ok, _ = self.flush_pending_batches(token=token, force_all=True)
                summary["batchesSent"] = sent_ok
                if self.db.count_pending_batches() == 0:
                    self.db.mark_successful_sync(synced_at)
                    try:
                        self.api.get_status(token)
                    except ApiError:
                        pass

            summary["pendingRemaining"] = self.db.count_pending_batches()
            self.snapshot.agent_status = (
                "En attente de connexion" if summary["pendingRemaining"] > 0 else "Opérationnel"
            )
            self.db.record_sync_event(
                "sync_cycle",
                "queued" if summary["pendingRemaining"] > 0 else "ok",
                f"Boîtes: {summary['mailboxesSynced']}, Nouveaux: {summary['newMessages']}, "
                f"Déplacements: {summary['movedMessages']}, En attente: {summary['pendingRemaining']}",
            )
            self._emit_snapshot()
            return summary
        except Exception as exc:
            self.snapshot.agent_status = "Erreur"
            self.snapshot.last_error = str(exc)
            self.db.record_sync_event("sync_cycle", "error", str(exc))
            self.logger.exception("Échec du cycle de synchronisation : %s", exc)
            self._emit_snapshot()
            raise
