"""Point d'entrée de TLMT Windows Agent.

Modes disponibles :
- Sans argument : interface graphique Windows en français (Tkinter).
- `--once`      : exécute un cycle complet de synchronisation puis quitte.
- `--headless`  : boucle automatique toutes les N minutes sans interface.
- `--diagnose`  : teste la configuration locale, SQLite et l'accès Outlook/serveur.
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

from tlmt_agent.api_client import TLMailApiClient
from tlmt_agent.config import AgentConfig, default_data_dir
from tlmt_agent.local_db import LocalDatabase
from tlmt_agent.logging_setup import setup_logging
from tlmt_agent.outlook_reader import OutlookClassicReader
from tlmt_agent.sync_engine import SyncEngine


def _build_runtime(config_path: Path):
    config = AgentConfig.load(config_path)
    config.ensure_directories()
    logger = setup_logging(config.log_file)
    db = LocalDatabase(config.db_path)
    api = TLMailApiClient(
        config.server_url,
        installation_id=config.installation_id,
        timeout_seconds=config.request_timeout_seconds,
        allow_insecure_localhost=config.allow_insecure_localhost,
        verify_tls=config.verify_tls,
    )
    outlook = OutlookClassicReader(logger=logger)
    engine = SyncEngine(config=config, db=db, api=api, outlook=outlook, logger=logger)
    return config, logger, db, outlook, engine


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="TLMT Windows Agent — Connecteur Outlook Classic")
    parser.add_argument(
        "--config",
        type=Path,
        default=default_data_dir() / "config.json",
        help="Chemin du fichier config.json",
    )
    parser.add_argument("--once", action="store_true", help="Exécute un seul cycle de synchronisation")
    parser.add_argument("--headless", action="store_true", help="Exécute en boucle sans interface")
    parser.add_argument("--diagnose", action="store_true", help="Diagnostic rapide Outlook + serveur")
    args = parser.parse_args(argv)

    if not args.once and not args.headless and not args.diagnose:
        config = AgentConfig.load(args.config)
        config.ensure_directories()
        logger = setup_logging(config.log_file)
        from tlmt_agent.autostart import register_autostart
        from tlmt_agent.gui import run_gui

        try:
            if register_autostart(args.config):
                logger.info("Démarrage automatique Windows activé pour la session utilisateur.")
        except OSError as exc:
            logger.warning("Impossible d'activer le démarrage automatique Windows : %s", exc)

        run_gui(args.config, logger)
        return 0

    config, logger, db, outlook, engine = _build_runtime(args.config)
    try:
        if args.diagnose:
            ok, msg = engine.test_connection()
            out = {"serverOk": ok, "serverMessage": msg, "dbPath": str(config.db_path)}
            try:
                out["outlookVersion"] = outlook.get_outlook_version()
            except Exception as exc:
                out["outlookError"] = str(exc)
            print(json.dumps(out, indent=2, ensure_ascii=False))
            return 0 if ok else 1

        if args.once:
            summary = engine.run_sync_cycle()
            print(json.dumps(summary, indent=2, ensure_ascii=False))
            return 0

        # Mode headless : scan local toutes les 5 min, envoi serveur toutes les N minutes.
        detection_interval_sec = 5 * 60
        upload_interval_sec = config.sync_interval_minutes * 60
        next_detection = time.monotonic() + 10.0
        next_upload = next_detection
        logger.info(
            "Mode sans interface : détection toutes les 5 min ; envoi toutes les %d min.",
            config.sync_interval_minutes,
        )
        while True:
            now = time.monotonic()
            if now >= next_detection:
                upload_due = now >= next_upload
                try:
                    engine.run_sync_cycle(upload_to_server=upload_due)
                except Exception as exc:
                    logger.error("Erreur lors de la détection headless : %s", exc)
                next_detection = time.monotonic() + detection_interval_sec
                if upload_due:
                    next_upload = time.monotonic() + upload_interval_sec
            time.sleep(1.0)
    finally:
        outlook.release()
        db.close()


if __name__ == "__main__":
    sys.exit(main())
