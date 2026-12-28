"""Tests unitaires de TLMT Windows Agent couvrant les 10 scénarios obligatoires et la sécurité."""

from __future__ import annotations

import sys
import tempfile
import time
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from tests.fake_outlook import FakeMessage, FakeOutlookBackend, FakeStore
from tlmt_agent.api_client import ApiError, _assert_no_forbidden_keys
from tlmt_agent.autostart import register_autostart
from tlmt_agent.config import AgentConfig, normalize_server_url
from tlmt_agent.local_db import LocalDatabase
from tlmt_agent.logging_setup import redact_secrets
from tlmt_agent.models import DetectedFolder, ObservedMessageMeta, ServerConfig, ServerMailboxConfig
from tlmt_agent.reconciliation import reconcile_mailbox_scan
from tlmt_agent.security import SecretStorageError, protect_secret
from tlmt_agent.sync_engine import SyncEngine
from tlmt_agent.outlook_reader import OutlookClassicReader


def _future_received_at(days: int = 1) -> str:
    """Date future stable pour tester un nouveau message après la baseline réelle."""
    value = datetime.now(timezone.utc) + timedelta(days=days)
    return value.isoformat().replace("+00:00", "Z")


class TestWindowsAutoStart(unittest.TestCase):
    def test_registers_current_user_run_entry_with_config_path(self) -> None:
        class FakeWinreg:
            HKEY_CURRENT_USER = object()
            KEY_SET_VALUE = 2
            REG_SZ = 1

            def __init__(self) -> None:
                self.values = {}
                self.closed = False

            def OpenKey(self, root, path, reserved, access):
                self.assertions = (root, path, reserved, access)
                return "fake-key"

            def SetValueEx(self, key, name, reserved, value_type, value):
                self.values[name] = (key, value_type, value)

            def CloseKey(self, key):
                self.closed = key == "fake-key"

        registry = FakeWinreg()
        ok = register_autostart(
            Path("C:/Users/Test/AppData/Local/TLMT-Agent/config.json"),
            executable_path="C:/Program Files/TLMT-Agent/TLMT-Agent.exe",
            winreg_module=registry,
            platform_name="win32",
            frozen=True,
        )
        self.assertTrue(ok)
        command = registry.values["TLMT Windows Agent"][2]
        self.assertIn("TLMT-Agent.exe", command)
        self.assertIn("--config", command)
        self.assertTrue(registry.closed)

    def test_does_not_register_outside_packaged_windows_app(self) -> None:
        self.assertFalse(
            register_autostart(Path("config.json"), platform_name="linux", frozen=True)
        )
        self.assertFalse(
            register_autostart(Path("config.json"), platform_name="win32", frozen=False)
        )


class MockApiClient:
    """Faux client API en mémoire permettant de simuler des coupures réseau et ACK."""

    def __init__(self, server_config: ServerConfig) -> None:
        self.server_config = server_config
        self.online = True
        self.token = "tlm_ag_mock_token_12345"
        self.registered = 0
        self.discoveries: list[list[dict]] = []
        self.sync_batches: list[dict] = []
        self.seen_keys: set[str] = set()

    def check_health(self) -> dict:
        if not self.online:
            raise ApiError("Réseau indisponible", transient=True)
        return {"status": "ok"}

    def register(self, **kwargs) -> dict:
        del kwargs
        if not self.online:
            raise ApiError("Réseau indisponible", transient=True)
        self.registered += 1
        return {"token": self.token, "installationId": "win-unit-01"}

    def get_config(self, token: str) -> ServerConfig:
        del token
        if not self.online:
            raise ApiError("Réseau indisponible", transient=True)
        return self.server_config

    def send_discovery(self, token: str, mailboxes_payload: list[dict]) -> dict:
        del token
        if not self.online:
            raise ApiError("Réseau indisponible", transient=True)
        _assert_no_forbidden_keys({"mailboxes": mailboxes_payload})
        self.discoveries.append(mailboxes_payload)
        return {"ok": True}

    def send_sync(self, token: str, sync_payload: dict) -> tuple[int, dict]:
        del token
        if not self.online:
            raise ApiError("Réseau indisponible", transient=True)
        _assert_no_forbidden_keys(sync_payload)
        key = sync_payload["idempotencyKey"]
        if key in self.seen_keys:
            return 200, {"ok": True, "duplicate": True}
        self.seen_keys.add(key)
        self.sync_batches.append(sync_payload)
        return 200, {"ok": True, "duplicate": False}

    def get_status(self, token: str) -> dict:
        del token
        if not self.online:
            raise ApiError("Réseau indisponible", transient=True)
        return {"ok": True, "agent": {"displayName": "PC-UNIT"}}


def _avr_store(messages: list[FakeMessage] | None = None) -> FakeStore:
    return FakeStore(
        store_id="store-avr-main",
        store_name="Boîte principale AVR",  # Intentionnellement différent du SMTP
        smtp_address="avrplomberie@avrplomberie.fr",
        store_type="primary_exchange",
        folders=[
            ("f-inbox", "Boîte de réception", None),
            ("f-01", "Boîte de réception/01 - Demandes à saisir", "f-inbox"),
            ("f-02", "Boîte de réception/02 - Documents à associer", "f-inbox"),
            ("f-03", "Boîte de réception/03 - Demandes traitées", "f-inbox"),
            ("f-04", "Boîte de réception/04 - Documents associés", "f-inbox"),
            ("f-04c", "Boîte de réception/04 - Documents associés/04c - Factures", "f-04"),
            (
                "f-04c-wait2",
                "Boîte de réception/04 - Documents associés/04c - Factures/En attente 2ème passage",
                "f-04c",
            ),
            ("f-junk", "Courrier indésirable", None),
        ],
        messages=messages or [],
    )


class TestTLMTAgentUnit(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.data_dir = Path(self.tmp.name)
        self.config = AgentConfig(
            server_url="https://tracking.example.fr",
            installation_id="win-unit-01",
            display_name="PC-UNIT",
            data_dir=str(self.data_dir),
            retry_base_seconds=1,
        )
        self.db = LocalDatabase(self.config.db_path, allow_test_secret_fallback=True)

    def tearDown(self) -> None:
        self.db.close()
        self.tmp.cleanup()

    def _make_engine(self, outlook: FakeOutlookBackend, api: MockApiClient) -> SyncEngine:
        return SyncEngine(
            config=self.config,
            db=self.db,
            api=api,  # type: ignore[arg-type]
            outlook=outlook,
        )

    def test_dashboard_installation_credentials_are_stored_protected(self) -> None:
        self.db.ensure_installation("dashboard-install-123", "https://tlmail-tracking.apploumproject.workers.dev")
        self.db.save_agent_token("tlm_ag_test_dashboard_token")
        self.assertEqual(self.db.get_agent_token(), "tlm_ag_test_dashboard_token")

    def test_01_detect_single_mailbox(self) -> None:
        outlook = FakeOutlookBackend([_avr_store()])
        api = MockApiClient(ServerConfig(server_time="2026-12-22T14:00:00Z"))
        engine = self._make_engine(outlook, api)

        mbs = engine.detect_mailboxes()
        self.assertEqual(len(mbs), 1)
        self.assertEqual(mbs[0].smtp_address, "avrplomberie@avrplomberie.fr")
        self.assertNotEqual(mbs[0].store_name, mbs[0].smtp_address)

    def test_02_detect_multiple_mailboxes_and_exclude_archive(self) -> None:
        stores = [
            _avr_store(),
            FakeStore(
                store_id="store-contact",
                store_name="Contact partagé",
                smtp_address="contact@avrplomberie.fr",
                store_type="shared_exchange",
            ),
            FakeStore(
                store_id="store-compta",
                store_name="Comptabilité",
                smtp_address="comptabilite@avrplomberie.fr",
                store_type="shared_exchange",
            ),
            FakeStore(
                store_id="store-archive",
                store_name="Archive en ligne - avrplomberie@avrplomberie.fr",
                smtp_address="avrplomberie@avrplomberie.fr",
                is_archive=True,
            ),
        ]
        engine = self._make_engine(FakeOutlookBackend(stores), MockApiClient(ServerConfig("2026-12-22T14:00:00Z")))
        mbs = engine.detect_mailboxes()
        self.assertEqual(len(mbs), 3)
        emails = {m.smtp_address for m in mbs}
        self.assertEqual(
            emails,
            {
                "avrplomberie@avrplomberie.fr",
                "contact@avrplomberie.fr",
                "comptabilite@avrplomberie.fr",
            },
        )
        self.assertTrue(all(not m.is_archive for m in mbs))

    def test_03_discover_nested_folders(self) -> None:
        msgs = [
            FakeMessage("<m1@test>", "SK1", "E1", "2026-12-22T10:00:00Z", "Boîte de réception"),
            FakeMessage(
                "<m2@test>",
                "SK2",
                "E2",
                "2026-12-22T10:05:00Z",
                "Boîte de réception/04 - Documents associés/04c - Factures/En attente 2ème passage",
            ),
        ]
        engine = self._make_engine(FakeOutlookBackend([_avr_store(msgs)]), MockApiClient(ServerConfig("2026-12-22T14:00:00Z")))
        found = engine.discover_folders()
        folders = found["avrplomberie@avrplomberie.fr"]
        self.assertEqual(len(folders), 8)
        deep = next(f for f in folders if f.name == "En attente 2ème passage")
        self.assertEqual(deep.parent_folder_id, "f-04c")
        self.assertEqual(deep.current_message_count, 1)
        junk = next(f for f in folders if f.name == "Courrier indésirable")
        self.assertTrue(junk.is_technical_or_archive)

    def test_excluded_deleted_items_folder_is_never_scanned_even_if_stale_config_lists_it(self) -> None:
        store = _avr_store(
            [
                FakeMessage(
                    "<deleted@avr>",
                    "SK-DELETED",
                    "E-DELETED",
                    "2026-12-22T09:00:00Z",
                    "Éléments supprimés",
                )
            ]
        )
        store.folders.append(("f-deleted", "Éléments supprimés", None))
        cfg = ServerConfig(
            server_time="2026-12-22T14:00:00Z",
            mailboxes=[
                ServerMailboxConfig(
                    email="avrplomberie@avrplomberie.fr",
                    company_name="AVR PLOMBERIE",
                    monitoring_enabled=True,
                    # Même si une ancienne configuration serveur le mentionne,
                    # un dossier technique exclu par défaut ne doit jamais être lu.
                    monitored_folders=["Éléments supprimés"],
                )
            ],
        )
        api = MockApiClient(cfg)
        engine = self._make_engine(FakeOutlookBackend([store]), api)

        result = engine.run_sync_cycle()

        self.assertEqual(result["messagesExamined"], 0)
        self.assertEqual(result["newMessages"], 0)
        self.assertEqual(result["movedMessages"], 0)
        self.assertEqual(len(api.sync_batches), 0)

    def test_04_to_07_baseline_known_new_and_move(self) -> None:
        store = _avr_store(
            [
                FakeMessage("<m1@avr>", "SK1", "E1", "2026-12-22T09:00:00Z", "Boîte de réception"),
                FakeMessage("<m2@avr>", "SK2", "E2", "2026-12-22T09:05:00Z", "Boîte de réception/01 - Demandes à saisir"),
                FakeMessage("<spam@avr>", "SKS", "ES", "2026-12-22T09:06:00Z", "Courrier indésirable"),
            ]
        )
        cfg = ServerConfig(
            server_time="2026-12-22T09:30:00Z",
            mailboxes=[
                ServerMailboxConfig(
                    email="avrplomberie@avrplomberie.fr",
                    company_name="AVR PLOMBERIE",
                    monitoring_enabled=True,
                    monitored_folders=[
                        "Boîte de réception",
                        "Boîte de réception/01 - Demandes à saisir",
                        "Boîte de réception/02 - Documents à associer",
                        "Boîte de réception/03 - Demandes traitées",
                    ],
                    excluded_folders=["Courrier indésirable"],
                )
            ],
        )
        api = MockApiClient(cfg)
        engine = self._make_engine(FakeOutlookBackend([store]), api)

        # Cycle 1 : baseline initiale -> 2 présents dans les dossiers surveillés (spam ignoré), 0 nouveau
        r1 = engine.run_sync_cycle()
        self.assertEqual(r1["messagesExamined"], 2)
        self.assertEqual(r1["newMessages"], 0)
        self.assertEqual(r1["movedMessages"], 0)
        self.assertEqual(len(api.sync_batches), 1)
        self.assertEqual(len(api.sync_batches[0]["presentMessages"]), 2)

        # Cycle 2 : aucun changement -> 0 nouveau, 0 déplacement (messages déjà connus)
        r2 = engine.run_sync_cycle()
        self.assertEqual(r2["messagesExamined"], 2)
        self.assertEqual(r2["newMessages"], 0)
        self.assertEqual(r2["movedMessages"], 0)

        # Cycle 3 : 1 nouveau message + 1 déplacement (EntryID change après move Outlook, PR_SEARCH_KEY/Message-ID conservés)
        store.messages[1].folder_path = "Boîte de réception/03 - Demandes traitées"
        store.messages[1].entry_id = "E2-NEW-AFTER-MOVE"
        store.messages.append(
            FakeMessage("<m3@avr>", "SK3", "E3", _future_received_at(), "Boîte de réception")
        )
        r3 = engine.run_sync_cycle()
        self.assertEqual(r3["messagesExamined"], 3)
        self.assertEqual(r3["newMessages"], 1)
        self.assertEqual(r3["movedMessages"], 1)
        latest = api.sync_batches[-1]
        self.assertEqual(latest["newMessages"][0]["internetMessageId"], "<m3@avr>")
        self.assertEqual(latest["movedMessages"][0]["internetMessageId"], "<m2@avr>")
        self.assertEqual(
            latest["movedMessages"][0]["fromFolderPath"],
            "Boîte de réception/01 - Demandes à saisir",
        )
        self.assertEqual(
            latest["movedMessages"][0]["toFolderPath"],
            "Boîte de réception/03 - Demandes traitées",
        )

    def test_queued_sync_batch_is_split_into_idempotent_parts(self) -> None:
        api = MockApiClient(ServerConfig(server_time="2026-12-24T10:00:00Z"))
        engine = self._make_engine(FakeOutlookBackend([_avr_store()]), api)
        messages = [
            {
                "internetMessageId": f"<backfill-{i}@avr>",
                "senderEmail": f"client{i}@example.fr",
                "subject": f"Historique {i}",
                "receivedAt": "2026-12-20T09:00:00Z",
                "folderPath": "Boîte de réception",
            }
            for i in range(77)
        ]
        self.db.enqueue_batch(
            "sync-existing-backfill",
            "sync",
            {
                "idempotencyKey": "sync-existing-backfill",
                "mailboxEmail": "avrplomberie@avrplomberie.fr",
                "syncedAt": "2026-12-24T10:00:00Z",
                "folders": [],
                "newMessages": [],
                "movedMessages": [],
                "presentMessages": messages,
                "missingMessages": [],
            },
        )

        sent, failed = engine.flush_pending_batches(token=api.token, force_all=True)

        self.assertEqual((sent, failed), (1, 0))
        self.assertEqual([len(batch["presentMessages"]) for batch in api.sync_batches], [50, 27])
        self.assertEqual(len({batch["idempotencyKey"] for batch in api.sync_batches}), 2)
        self.assertEqual(
            sum(len(batch["presentMessages"]) for batch in api.sync_batches),
            77,
        )
        self.assertEqual(self.db.count_pending_batches(), 0)

    def test_discovery_queue_splits_large_mailbox_payload_before_server_send(self) -> None:
        api = MockApiClient(ServerConfig(server_time="2026-12-24T10:00:00Z"))
        engine = self._make_engine(FakeOutlookBackend([_avr_store()]), api)
        folders = [
            {
                "externalFolderId": f"folder-{i}",
                "parentFolderId": None,
                "fullPath": f"Root/Folder {i}",
                "name": f"Folder {i}",
                "currentMessageCount": i,
            }
            for i in range(27)
        ]
        self.db.enqueue_batch(
            "disc-large-test",
            "discovery",
            {"mailboxes": [{"email": "avrplomberie@avrplomberie.fr", "folders": folders}]},
        )

        sent, failed = engine.flush_pending_batches(token=api.token, force_all=True)

        self.assertEqual((sent, failed), (1, 0))
        self.assertEqual([len(batch[0]["folders"]) for batch in api.discoveries], [10, 10, 7])
        self.assertEqual(self.db.count_pending_batches(), 0)

    def test_messages_missing_from_all_monitored_folders_are_reported_as_unknown(self) -> None:
        store = _avr_store([
            FakeMessage("<gone@avr>", "SK-GONE", "E-GONE", "2026-12-22T10:00:00Z", "Boîte de réception"),
            FakeMessage("<stay@avr>", "SK-STAY", "E-STAY", "2026-12-22T10:05:00Z", "Boîte de réception"),
        ])
        config = ServerConfig(
            server_time="2026-12-24T10:00:00Z",
            mailboxes=[
                ServerMailboxConfig(
                    email="avrplomberie@avrplomberie.fr",
                    company_name="AVR PLOMBERIE",
                    monitoring_enabled=True,
                    monitored_folders=["Boîte de réception"],
                    excluded_folders=[],
                )
            ],
        )
        api = MockApiClient(config)
        engine = self._make_engine(FakeOutlookBackend([store]), api)

        first = engine.run_sync_cycle()
        self.assertEqual(first["messagesExamined"], 2)
        self.assertEqual(api.sync_batches[-1]["missingMessages"], [])

        # Une disparition du périmètre n'est jamais transformée en déplacement inventé.
        store.messages = [message for message in store.messages if message.internet_message_id != "<gone@avr>"]
        second = engine.run_sync_cycle()
        self.assertEqual(second["movedMessages"], 0)
        missing = api.sync_batches[-1]["missingMessages"]
        self.assertEqual(len(missing), 1)
        self.assertEqual(missing[0]["internetMessageId"], "<gone@avr>")
        self.assertEqual(missing[0]["receivedAt"], "2026-12-22T10:00:00Z")

    def test_reappearing_message_does_not_create_a_move_from_stale_folder(self) -> None:
        store = _avr_store([
            FakeMessage("<reappeared@avr>", "SK-REAPPEARED", "E-OLD", "2026-12-22T10:00:00Z", "Boîte de réception"),
        ])
        config = ServerConfig(
            server_time="2026-12-24T10:00:00Z",
            mailboxes=[
                ServerMailboxConfig(
                    email="avrplomberie@avrplomberie.fr",
                    company_name="AVR PLOMBERIE",
                    monitoring_enabled=True,
                    monitored_folders=[
                        "Boîte de réception",
                        "Boîte de réception/01 - Demandes à saisir",
                    ],
                    excluded_folders=[],
                )
            ],
        )
        api = MockApiClient(config)
        engine = self._make_engine(FakeOutlookBackend([store]), api)

        engine.run_sync_cycle()  # Baseline dans Inbox

        # Le message disparaît du périmètre : son emplacement devient Unknown.
        store.messages = []
        second = engine.run_sync_cycle()
        self.assertEqual(second["movedMessages"], 0)
        self.assertEqual(api.sync_batches[-1]["missingMessages"][0]["internetMessageId"], "<reappeared@avr>")

        # Il réapparaît dans un autre dossier surveillé avec un EntryID différent.
        # Le passage par d'éventuels dossiers non surveillés reste inconnu.
        store.messages = [
            FakeMessage(
                "<reappeared@avr>",
                "SK-REAPPEARED",
                "E-NEW",
                "2026-12-22T10:00:00Z",
                "Boîte de réception/01 - Demandes à saisir",
            )
        ]
        third = engine.run_sync_cycle()
        self.assertEqual(third["newMessages"], 0)
        self.assertEqual(third["movedMessages"], 0)
        self.assertEqual(api.sync_batches[-1]["movedMessages"], [])
        self.assertEqual(
            api.sync_batches[-1]["presentMessages"][0]["folderPath"],
            "Boîte de réception/01 - Demandes à saisir",
        )

    def test_discovery_queue_keeps_original_batch_when_a_subchunk_fails(self) -> None:
        class FailingDiscoveryApi(MockApiClient):
            def __init__(self, config):
                super().__init__(config)
                self.calls = 0

            def send_discovery(self, token, mailboxes_payload):
                self.calls += 1
                if self.calls == 2:
                    raise ApiError("Réseau indisponible : timeout", transient=True)
                return super().send_discovery(token, mailboxes_payload)

        api = FailingDiscoveryApi(ServerConfig(server_time="2026-12-24T10:00:00Z"))
        engine = self._make_engine(FakeOutlookBackend([_avr_store()]), api)
        folders = [{"fullPath": f"Root/Folder {i}"} for i in range(25)]
        self.db.enqueue_batch(
            "disc-retry-test",
            "discovery",
            {"mailboxes": [{"email": "avrplomberie@avrplomberie.fr", "folders": folders}]},
        )

        sent, failed = engine.flush_pending_batches(token=api.token, force_all=True)

        self.assertEqual((sent, failed), (0, 1))
        self.assertEqual(self.db.count_pending_batches(), 1)
        self.assertEqual(api.calls, 2)

    def test_five_minute_local_scan_queues_events_without_uploading(self) -> None:
        store = _avr_store(
            [FakeMessage("<base@avr>", "SK-BASE", "E-BASE", "2026-12-22T09:00:00Z", "Boîte de réception")]
        )
        api = MockApiClient(ServerConfig(
            server_time="2026-12-24T09:00:00Z",
            mailboxes=[ServerMailboxConfig(
                email="avrplomberie@avrplomberie.fr",
                company_name="AVR PLOMBERIE",
                monitoring_enabled=True,
                monitored_folders=["Boîte de réception"],
                excluded_folders=[],
            )],
        ))
        engine = self._make_engine(FakeOutlookBackend([store]), api)

        # Premier démarrage : baseline, configuration et transmission initiale.
        engine.run_sync_cycle()
        sent_before = len(api.sync_batches)
        discoveries_before = len(api.discoveries)

        # Scan intermédiaire : l'événement est durablement mis en file SQLite,
        # sans requête de transmission au serveur.
        store.messages.append(
            FakeMessage("<five-minute@avr>", "SK-5M", "E-5M", _future_received_at(), "Boîte de réception")
        )
        scanned = engine.run_sync_cycle(upload_to_server=False)
        self.assertEqual(scanned["newMessages"], 1)
        self.assertEqual(len(api.sync_batches), sent_before)
        self.assertEqual(len(api.discoveries), discoveries_before)
        self.assertGreater(self.db.count_pending_batches(), 0)

        # À l'échéance des 30 minutes, le lot local est envoyé sans doublon.
        uploaded = engine.run_sync_cycle(upload_to_server=True)
        self.assertEqual(uploaded["newMessages"], 0)
        self.assertEqual(self.db.count_pending_batches(), 0)
        self.assertEqual(
            sum(len(batch["newMessages"]) for batch in api.sync_batches),
            1,
        )
        uploaded_new_ids = [
            message["internetMessageId"]
            for batch in api.sync_batches
            for message in batch["newMessages"]
        ]
        self.assertIn("<five-minute@avr>", uploaded_new_ids)

    def test_08_to_10_offline_queue_recovery_and_no_duplicates(self) -> None:
        store = _avr_store(
            [FakeMessage("<m1@avr>", "SK1", "E1", "2026-12-22T09:00:00Z", "Boîte de réception")]
        )
        cfg = ServerConfig(
            server_time="2026-12-22T10:00:00Z",
            mailboxes=[
                ServerMailboxConfig(
                    email="avrplomberie@avrplomberie.fr",
                    company_name="AVR PLOMBERIE",
                    monitoring_enabled=True,
                    monitored_folders=[
                        "Boîte de réception",
                        "Boîte de réception/01 - Demandes à saisir",
                    ],
                )
            ],
        )
        api = MockApiClient(cfg)
        engine = self._make_engine(FakeOutlookBackend([store]), api)

        # Baseline en ligne
        engine.run_sync_cycle()
        self.assertEqual(self.db.count_pending_batches(), 0)

        # Coupure réseau : nouveau message conservé en file SQLite locale
        api.online = False
        store.messages.append(
            FakeMessage("<m-offline@avr>", "SKO", "EO", _future_received_at(), "Boîte de réception")
        )
        r_off = engine.run_sync_cycle()
        self.assertTrue(r_off["offline"])
        self.assertGreaterEqual(self.db.count_pending_batches(), 1)
        self.assertEqual(r_off["newMessages"], 1)

        # Retour connexion : file vidée automatiquement après ACK, puis aucun doublon sur sync suivante
        api.online = True
        r_back = engine.run_sync_cycle()
        self.assertFalse(r_back["offline"])
        self.assertEqual(self.db.count_pending_batches(), 0)
        new_sent = sum(len(b["newMessages"]) for b in api.sync_batches)
        self.assertEqual(new_sent, 1)

        r_repeat = engine.run_sync_cycle()
        self.assertEqual(r_repeat["newMessages"], 0)
        self.assertEqual(r_repeat["movedMessages"], 0)
        self.assertEqual(sum(len(b["newMessages"]) for b in api.sync_batches), 1)

    def test_move_keeps_last_known_sender_subject_and_received_date_when_outlook_omits_them(self) -> None:
        folder = DetectedFolder(
            mailbox_email="avrplomberie@avrplomberie.fr",
            external_folder_id="f-inbox",
            parent_folder_id=None,
            name="Boîte de réception",
            full_path="Boîte de réception",
            current_message_count=1,
        )
        current = ObservedMessageMeta(
            mailbox_email="avrplomberie@avrplomberie.fr",
            folder_path="Boîte de réception/03 - Demandes traitées",
            entry_id="E-NEW",
            store_id="store-avr-main",
            pr_search_key="SK-MOVE",
            internet_message_id="<move-details@avr>",
            received_at=None,
            fingerprint="fp-move-details",
            sender_email=None,
            subject=None,
        )
        previous = [{
            "id": 42,
            "internet_message_id": "<move-details@avr>",
            "pr_search_key": "SK-MOVE",
            "entry_id": "E-OLD",
            "fingerprint": "fp-move-details",
            "current_folder_path": "Boîte de réception/02 - Documents à associer",
            "received_at": "2026-12-23T08:15:00Z",
            "sender_email": "client@example.fr",
            "subject": "Facture à associer",
            "is_present_last_scan": 1,
        }]

        plan = reconcile_mailbox_scan(
            mailbox_email="avrplomberie@avrplomberie.fr",
            monitored_folders=[folder],
            previous_rows=previous,
            current_messages=[current],
            detected_at="2026-12-24T09:45:31.595Z",
            is_initial_baseline=False,
        )

        self.assertEqual(len(plan.moved_messages), 1)
        move = plan.moved_messages[0]
        self.assertEqual(move["senderEmail"], "client@example.fr")
        self.assertEqual(move["subject"], "Facture à associer")
        self.assertEqual(move["receivedAt"], "2026-12-23T08:15:00Z")
        self.assertEqual(move["movedAt"], "2026-12-24T09:45:31.595Z")
        self.assertEqual(move["entryId"], "E-NEW")
        self.assertEqual(move["internetMessageId"], "<move-details@avr>")

    def test_late_loaded_exchange_history_is_not_counted_as_new(self) -> None:
        folder = DetectedFolder(
            mailbox_email="avrplomberie@avrplomberie.fr",
            external_folder_id="f-inbox",
            parent_folder_id=None,
            name="Boîte de réception",
            full_path="Boîte de réception",
            current_message_count=0,
        )
        historical = ObservedMessageMeta(
            mailbox_email="avrplomberie@avrplomberie.fr",
            folder_path="Boîte de réception",
            entry_id="E-HIST",
            store_id="store-avr-main",
            pr_search_key="SK-HIST",
            internet_message_id="<historical@avr>",
            received_at="2026-12-20T09:00:00Z",
            fingerprint="fp-historical",
        )
        plan = reconcile_mailbox_scan(
            mailbox_email="avrplomberie@avrplomberie.fr",
            monitored_folders=[folder],
            previous_rows=[],
            current_messages=[historical],
            detected_at="2026-12-24T10:00:00Z",
            is_initial_baseline=False,
            baseline_at="2026-12-22T10:00:00Z",
        )
        self.assertEqual(plan.new_messages, [])
        self.assertEqual(len(plan.present_messages), 1)
        self.assertEqual(plan.present_messages[0]["internetMessageId"], "<historical@avr>")

        recent = ObservedMessageMeta(
            mailbox_email="avrplomberie@avrplomberie.fr",
            folder_path="Boîte de réception",
            entry_id="E-NEW",
            store_id="store-avr-main",
            pr_search_key="SK-NEW",
            internet_message_id="<new@avr>",
            received_at="2026-12-23T09:00:00Z",
            fingerprint="fp-new",
        )
        recent_plan = reconcile_mailbox_scan(
            mailbox_email="avrplomberie@avrplomberie.fr",
            monitored_folders=[folder],
            previous_rows=[],
            current_messages=[recent],
            detected_at="2026-12-24T10:00:00Z",
            is_initial_baseline=False,
            baseline_at="2026-12-22T10:00:00Z",
        )
        self.assertEqual(len(recent_plan.new_messages), 1)
        self.assertEqual(recent_plan.present_messages, [])

    def test_security_guards(self) -> None:
        # 1. HTTPS obligatoire hors localhost
        with self.assertRaises(ValueError):
            normalize_server_url("http://tracking.client.fr")
        self.assertEqual(
            normalize_server_url("http://127.0.0.1:3099", allow_insecure_localhost=True),
            "http://127.0.0.1:3099",
        )

        # 2. Aucun champ corps/PJ autorisé dans les payloads
        with self.assertRaises(ValueError):
            _assert_no_forbidden_keys({"newMessages": [{"folderPath": "Inbox", "body": "SECRET"}]})
        with self.assertRaises(ValueError):
            _assert_no_forbidden_keys({"newMessages": [{"attachments": [{"name": "a.pdf"}]}]})

        # 3. Masquage automatique des secrets dans les journaux
        masked = redact_secrets("Authorization: Bearer tlm_ag_secret999 x-enrollment-key: topsecret")
        self.assertNotIn("tlm_ag_secret999", masked)
        self.assertNotIn("topsecret", masked)

        # 4. Refus du stockage en clair hors Windows sans flag explicite de test
        if sys.platform != "win32":
            with self.assertRaises(SecretStorageError):
                protect_secret("tlm_ag_demo", allow_test_fallback=False)


class TestOutlookMetadataFallback(unittest.TestCase):
    def test_exchange_sender_and_subject_are_recovered_without_reading_body(self) -> None:
        class ExchangeUser:
            PrimarySmtpAddress = "Client.Example@Example.fr"

        class Sender:
            def GetExchangeUser(self):
                return ExchangeUser()

        class Item:
            SenderEmailAddress = "/O=ORG/OU=EXCHANGE/CN=RECIPIENTS/CN=CLIENT"
            Subject = "  Demande de dépannage  "
            ReceivedTime = "2026-12-23T10:15:00Z"

            def __init__(self):
                self.Sender = Sender()

        class Namespace:
            def __init__(self):
                self.calls = 0

            def GetItemFromID(self, entry_id, store_id):
                self.calls += 1
                self.args = (entry_id, store_id)
                return Item()

        reader = OutlookClassicReader()
        reader._namespace = Namespace()
        sender, subject, received = reader._read_item_metadata_fallback("ENTRY-1", "STORE-1")
        # Le scan suivant réutilise le résultat sans nouvel appel COM.
        cached = reader._read_item_metadata_fallback("ENTRY-1", "STORE-1")

        self.assertEqual(cached, (sender, subject, received))
        self.assertEqual(reader._namespace.calls, 1)
        self.assertEqual(sender, "client.example@example.fr")
        self.assertEqual(subject, "Demande de dépannage")
        self.assertEqual(received, "2026-12-23T10:15:00Z")
        self.assertEqual(reader._namespace.args, ("ENTRY-1", "STORE-1"))

    def test_partial_metadata_cache_retries_missing_received_time_after_ttl(self) -> None:
        class Item:
            SenderEmailAddress = "client@example.fr"
            Subject = "Facture"
            ReceivedTime = "2026-12-23T10:15:00Z"

        class Namespace:
            def __init__(self):
                self.calls = 0

            def GetItemFromID(self, entry_id, store_id):
                self.calls += 1
                return Item()

        reader = OutlookClassicReader()
        reader._namespace = Namespace()
        reader._metadata_fallback_cache[("STORE-1", "ENTRY-1")] = (
            time.monotonic() - 31 * 60,
            ("client@example.fr", "Facture", None),
        )

        values = reader._read_item_metadata_fallback("ENTRY-1", "STORE-1")

        self.assertEqual(reader._namespace.calls, 1)
        self.assertEqual(values, ("client@example.fr", "Facture", "2026-12-23T10:15:00Z"))

    def test_backfill_version_two_retries_existing_installations_once(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            config = AgentConfig(
                server_url="https://tracking.example.fr",
                installation_id="backfill-version-test",
                display_name="PC-TEST",
                data_dir=temp_dir,
            )
            db = LocalDatabase(config.db_path, allow_test_secret_fallback=True)
            try:
                db.mark_metadata_backfill_completed(
                    "avrplomberie@avrplomberie.fr", "2026-12-24T10:00:00Z", version=1
                )
                self.assertFalse(db.is_metadata_backfill_completed("avrplomberie@avrplomberie.fr"))
                db.mark_metadata_backfill_completed(
                    "avrplomberie@avrplomberie.fr", "2026-12-24T11:00:00Z", version=2
                )
                self.assertTrue(db.is_metadata_backfill_completed("avrplomberie@avrplomberie.fr"))
            finally:
                db.close()


if __name__ == "__main__":
    unittest.main(verbosity=2)
