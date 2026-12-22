"""Test d'intégration réel bout-en-bout : TLMT Windows Agent (Python) -> TLMail Tracking (Node/Express/SQLite).

Démarre une instance isolée du vrai serveur web sur le port 3098 avec une base
SQLite temporaire, pilote un cycle complet (register -> config -> discovery ->
sync baseline -> sync incrémental + déplacement -> rejeu idempotent) et vérifie
les KPIs exacts retournés par `/api/dashboard`.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.request
from pathlib import Path

AGENT_ROOT = Path(__file__).resolve().parent.parent
REPO_ROOT = AGENT_ROOT.parent
if str(AGENT_ROOT) not in sys.path:
    sys.path.insert(0, str(AGENT_ROOT))

from tests.fake_outlook import FakeMessage, FakeOutlookBackend, FakeStore
from tlmt_agent.api_client import TLMailApiClient
from tlmt_agent.config import AgentConfig
from tlmt_agent.local_db import LocalDatabase
from tlmt_agent.sync_engine import SyncEngine

PORT = 3098
BASE_URL = f"http://127.0.0.1:{PORT}"


def _http_json(method: str, path: str, payload: dict | None = None, token: str | None = None) -> tuple[int, dict]:
    headers = {"Accept": "application/json"}
    data = None
    if payload is not None:
        headers["Content-Type"] = "application/json"
        data = json.dumps(payload).encode("utf-8")
    if token:
        headers["Authorization"] = f"Bearer {token}"
    req = urllib.request.Request(f"{BASE_URL}{path}", data=data, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=10) as resp:
        return int(resp.status), json.loads(resp.read().decode("utf-8"))


import uuid


class TestAgentWithRealServerE2E(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.tmp_path = Path(self.tmp.name)
        db_name = f"server-e2e-{uuid.uuid4().hex[:8]}.sqlite"
        self.server_db = REPO_ROOT / "data" / db_name

        env = dict(os.environ)
        env["NODE_ENV"] = "production"
        env["PORT"] = str(PORT)
        env["DB_PATH"] = f"./data/{db_name}"
        env["AGENT_ENROLLMENT_KEY"] = "e2e-enroll-key-2026"

        self.proc = subprocess.Popen(
            ["node", "--import", "tsx", "server.ts"],
            cwd=str(REPO_ROOT),
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        deadline = time.monotonic() + 15.0
        while time.monotonic() < deadline:
            try:
                status, body = _http_json("GET", "/api/health")
                if status == 200 and body.get("status") == "ok":
                    break
            except Exception:
                time.sleep(0.15)
        else:
            raise RuntimeError("Le serveur TLMail Tracking isolé n'a pas démarré.")

    def tearDown(self) -> None:
        if self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.proc.kill()
        for suffix in ("", "-wal", "-shm"):
            f = Path(f"{self.server_db}{suffix}")
            if f.exists():
                f.unlink()
        self.tmp.cleanup()

    def test_full_agent_to_server_lifecycle(self) -> None:
        # 1. Admin setup + création entreprise + boîte mail
        status, setup = _http_json(
            "POST",
            "/api/auth/setup",
            {
                "email": "admin@e2e.local",
                "displayName": "Admin E2E",
                "password": "StrongPassword!2026",
            },
        )
        self.assertEqual(status, 201)
        admin_token = setup["token"]

        _, company_res = _http_json(
            "POST",
            "/api/companies",
            {"name": "AVR PLOMBERIE E2E", "contactEmail": "dir@avr-e2e.fr"},
            token=admin_token,
        )
        company_id = company_res["company"]["id"]

        _, mb_res = _http_json(
            "POST",
            "/api/mailboxes",
            {"companyId": company_id, "email": "avrplomberie@avrplomberie.fr"},
            token=admin_token,
        )
        mailbox_id = mb_res["mailbox"]["id"]

        # 2. Initialisation de l'agent Python
        agent_cfg = AgentConfig(
            server_url=BASE_URL,
            installation_id="win-e2e-python-01",
            display_name="PC-AVR-E2E",
            data_dir=str(self.tmp_path / "agent-data"),
            allow_insecure_localhost=True,
        )
        db = LocalDatabase(agent_cfg.db_path, allow_test_secret_fallback=True)
        try:
            api = TLMailApiClient(
                agent_cfg.server_url,
                installation_id=agent_cfg.installation_id,
                allow_insecure_localhost=True,
            )
            store = FakeStore(
                store_id="store-avr-1",
                store_name="Boîte principale",
                smtp_address="avrplomberie@avrplomberie.fr",
                folders=[
                    ("f-inbox", "Boîte de réception", None),
                    ("f-01", "Boîte de réception/01 - Demandes à saisir", "f-inbox"),
                    ("f-03", "Boîte de réception/03 - Demandes traitées", "f-inbox"),
                    ("f-junk", "Courrier indésirable", None),
                ],
                messages=[
                    FakeMessage("<e2e-1@avr.fr>", "SK1", "E1", "2026-12-22T09:00:00Z", "Boîte de réception"),
                    FakeMessage(
                        "<e2e-2@avr.fr>",
                        "SK2",
                        "E2",
                        "2026-12-22T09:05:00Z",
                        "Boîte de réception/01 - Demandes à saisir",
                    ),
                ],
            )
            outlook = FakeOutlookBackend([store])
            engine = SyncEngine(config=agent_cfg, db=db, api=api, outlook=outlook)

            # Cycle 1 : enregistrement (avec clé d'enrôlement) + découverte des dossiers
            res1 = engine.run_sync_cycle(enrollment_key="e2e-enroll-key-2026")
            self.assertEqual(res1["foldersDiscovered"], 4)
            self.assertEqual(db.count_pending_batches(), 0)

            # Vérifier que le site a bien reçu les 4 dossiers et exclu "Courrier indésirable"
            _, folders_res = _http_json(
                "GET",
                f"/api/folders?mailboxId={mailbox_id}",
                token=admin_token,
            )
            self.assertEqual(len(folders_res["folders"]), 4)
            junk = next(f for f in folders_res["folders"] if f["fullPath"] == "Courrier indésirable")
            self.assertFalse(junk["isMonitored"])

            # Cycle 2 : baseline initiale des dossiers surveillés (2 messages présents, 0 nouveau)
            res2 = engine.run_sync_cycle()
            self.assertEqual(res2["messagesExamined"], 2)
            self.assertEqual(res2["newMessages"], 0)
            self.assertEqual(res2["movedMessages"], 0)

            # Cycle 3 : 1 nouveau message + 1 déplacement (01 -> 03)
            store.messages[1].folder_path = "Boîte de réception/03 - Demandes traitées"
            store.messages[1].entry_id = "E2-MOVED"
            store.messages.append(
                FakeMessage("<e2e-3@avr.fr>", "SK3", "E3", "2026-12-22T10:15:00Z", "Boîte de réception")
            )
            res3 = engine.run_sync_cycle()
            self.assertEqual(res3["messagesExamined"], 3)
            self.assertEqual(res3["newMessages"], 1)
            self.assertEqual(res3["movedMessages"], 1)
            self.assertEqual(db.count_pending_batches(), 0)

            # Cycle 4 : resynchronisation sans changement -> 0 doublon
            res4 = engine.run_sync_cycle()
            self.assertEqual(res4["newMessages"], 0)
            self.assertEqual(res4["movedMessages"], 0)

            # Vérification finale dans le vrai tableau de bord TLMail Tracking
            _, dash = _http_json("GET", "/api/dashboard?origin=real&periodDays=7", token=admin_token)
            kpis = dash["kpis"]
            self.assertEqual(kpis["activeCompanies"], 1)
            self.assertEqual(kpis["monitoredMailboxes"], 1)
            self.assertEqual(kpis["totalMessagesCurrent"], 3)
            self.assertEqual(kpis["totalTrackedMessages"], 3)
            self.assertEqual(kpis["newMessagesInPeriod"], 1)
            self.assertEqual(kpis["movedMessagesInPeriod"], 1)
            self.assertEqual(kpis["connectedAgents"], 1)
        finally:
            db.close()


if __name__ == "__main__":
    unittest.main(verbosity=2)
