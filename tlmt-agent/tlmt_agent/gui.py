"""Interface Windows simple en français pour TLMT Windows Agent (Tkinter / ttk).

Architecture multi-thread sûre pour COM :
- Le thread principal gère uniquement l'affichage Tkinter.
- Un unique thread ouvrier dédié initialise Outlook Classic (COM STA), SQLite
  et le client HTTPS, en recevant les commandes via une file `queue.Queue`.
"""

from __future__ import annotations

import logging
import os
import platform
import queue
import subprocess
import threading
import time
from pathlib import Path
from typing import Optional

from . import APP_NAME, __version__
from .api_client import TLMailApiClient
from .config import AgentConfig
from .local_db import LocalDatabase
from .models import AgentSnapshot
from .outlook_reader import OutlookClassicReader
from .sync_engine import SyncEngine


class AgentWorkerThread(threading.Thread):
    """Thread ouvrier unique exécutant toutes les opérations COM, SQLite et HTTP."""

    def __init__(
        self,
        *,
        config_path: Path,
        logger: logging.Logger,
        command_queue: "queue.Queue[tuple[str, dict]]",
        event_queue: "queue.Queue[tuple[str, object]]",
    ) -> None:
        super().__init__(daemon=True, name="TLMT-COM-Worker")
        self.config_path = config_path
        self.logger = logger
        self.command_queue = command_queue
        self.event_queue = event_queue
        self._stop_event = threading.Event()
        self._next_detection = time.monotonic() + 10.0
        self._next_upload = time.monotonic() + 10.0
        self._next_command_poll = time.monotonic() + 10.0

    def stop(self) -> None:
        self._stop_event.set()
        self.command_queue.put(("stop", {}))

    def _emit_status(self, snapshot: AgentSnapshot) -> None:
        self.event_queue.put(("snapshot", snapshot))

    def _emit_message(self, level: str, text: str) -> None:
        self.event_queue.put(("message", (level, text)))

    def run(self) -> None:
        config = AgentConfig.load(self.config_path)
        config.ensure_directories()
        db = LocalDatabase(config.db_path)
        outlook = OutlookClassicReader(logger=self.logger)

        def build_engine(cfg: AgentConfig) -> SyncEngine:
            api = TLMailApiClient(
                cfg.server_url,
                installation_id=cfg.installation_id,
                timeout_seconds=cfg.request_timeout_seconds,
                allow_insecure_localhost=cfg.allow_insecure_localhost,
                verify_tls=cfg.verify_tls,
            )
            return SyncEngine(
                config=cfg,
                db=db,
                api=api,
                outlook=outlook,
                logger=self.logger,
                on_snapshot=self._emit_status,
            )

        engine = build_engine(config)
        self._emit_status(engine.snapshot)
        # Premier scan + envoi au démarrage, puis scans toutes les 5 min et envois toutes les 30 min.
        self._next_detection = time.monotonic() + 10.0
        self._next_upload = time.monotonic() + 10.0

        try:
            while not self._stop_event.is_set():
                try:
                    cmd, payload = self.command_queue.get(timeout=1.0)
                except queue.Empty:
                    now = time.monotonic()
                    if now >= self._next_command_poll:
                        self._next_command_poll = now + 5.0
                        token = db.get_agent_token()
                        if token:
                            try:
                                remote_command = engine.api.get_next_command(token)
                                if remote_command and remote_command.get("id"):
                                    command_id = str(remote_command["id"])
                                    self._emit_message("info", "Synchronisation demandée depuis le tableau de bord…")
                                    try:
                                        result = engine.run_sync_cycle(upload_to_server=True, force_retry_pending=True)
                                        message = (
                                            f"Sync terminée : {result['mailboxesSynced']} boîte(s), "
                                            f"{result['newMessages']} nouveau(x), {result['movedMessages']} déplacement(s), "
                                            f"{result['pendingRemaining']} lot(s) en attente."
                                        )
                                        engine.api.complete_command(token, command_id, success=not result["offline"], message=message)
                                        self._next_detection = time.monotonic() + 5 * 60
                                        self._next_upload = time.monotonic() + (config.sync_interval_minutes * 60)
                                        self._emit_message("info" if not result["offline"] else "error", message)
                                    except Exception as command_error:
                                        try:
                                            engine.api.complete_command(token, command_id, success=False, message=str(command_error))
                                        except Exception:
                                            self.logger.exception("Impossible de confirmer l'échec de la commande distante")
                                        self._emit_message("error", f"Synchronisation distante échouée : {command_error}")
                            except Exception as poll_error:
                                self.logger.debug("Vérification commande distante : %s", poll_error)
                    if now >= self._next_detection:
                        upload_due = now >= self._next_upload
                        try:
                            result = engine.run_sync_cycle(upload_to_server=upload_due)
                            self._next_detection = time.monotonic() + 5 * 60
                            if upload_due:
                                self._next_upload = time.monotonic() + (config.sync_interval_minutes * 60)
                            mode = "Détection + envoi" if upload_due else "Détection locale"
                            self._emit_message(
                                "info",
                                f"{mode} terminée : {result['messagesExamined']} message(s) examiné(s), "
                                f"{result['pendingRemaining']} lot(s) en attente.",
                            )
                        except Exception as exc:
                            # On garde les lots SQLite ; la prochaine tentative n'interrompt pas Outlook.
                            self._next_detection = time.monotonic() + 5 * 60
                            if upload_due:
                                self._next_upload = time.monotonic() + (config.sync_interval_minutes * 60)
                            self._emit_message("error", f"Détection automatique : {exc}")
                    continue

                if cmd == "stop":
                    break

                try:
                    if cmd == "test_connection":
                        ok, msg = engine.test_connection()
                        self._emit_message("info" if ok else "error", msg)
                    elif cmd == "detect_mailboxes":
                        mbs = engine.detect_mailboxes()
                        self._emit_message("info", f"{len(mbs)} boîte(s) Outlook détectée(s).")
                    elif cmd == "discover_folders":
                        by_email = engine.discover_folders(send_to_server=bool(db.get_agent_token()))
                        total = sum(len(v) for v in by_email.values())
                        self._emit_message(
                            "info",
                            f"{total} dossier(s) découvert(s) sur {len(by_email)} boîte(s).",
                        )
                    elif cmd == "sync_now":
                        res = engine.run_sync_cycle(enrollment_key=payload.get("enrollment_key"))
                        self._next_detection = time.monotonic() + 5 * 60
                        self._next_upload = time.monotonic() + (config.sync_interval_minutes * 60)
                        self._emit_message(
                            "info",
                            f"Sync terminée : {res['mailboxesSynced']} boîte(s), "
                            f"{res['newMessages']} nouveau(x), {res['movedMessages']} déplacement(s), "
                            f"{res['pendingRemaining']} lot(s) en attente.",
                        )
                    elif cmd == "save_config":
                        new_url = str(payload.get("server_url", "")).strip()
                        new_name = str(payload.get("display_name", "")).strip()
                        new_interval = int(payload.get("sync_interval_minutes", 30))
                        new_key = str(payload.get("enrollment_key", "")).strip()
                        new_installation_id = str(payload.get("installation_id", "")).strip()
                        new_agent_token = str(payload.get("agent_token", "")).strip()
                        previous_installation_id = config.installation_id

                        config.server_url = new_url
                        if new_name:
                            config.display_name = new_name
                        if new_installation_id:
                            config.installation_id = new_installation_id
                        config.sync_interval_minutes = new_interval
                        config.save(self.config_path)

                        # Le jeton individuel du dashboard est protégé par DPAPI dans SQLite.
                        # Si l'identifiant change sans nouveau jeton, l'ancien jeton ne doit pas être réutilisé.
                        if config.installation_id != previous_installation_id and not new_agent_token:
                            db.clear_agent_token()
                        if new_agent_token:
                            db.save_agent_token(new_agent_token)
                        if new_key:
                            db.save_enrollment_key(new_key)

                        engine = build_engine(config)
                        self._next_detection = time.monotonic() + 5 * 60
                        self._next_upload = time.monotonic() + (config.sync_interval_minutes * 60)
                        self._emit_message("info", "Configuration enregistrée localement.")
                        self._emit_status(engine.snapshot)
                except Exception as exc:
                    self._emit_message("error", str(exc))
        finally:
            outlook.release()
            db.close()


def _open_path_in_os(path: Path) -> None:
    path.mkdir(parents=True, exist_ok=True)
    if platform.system() == "Windows":
        os.startfile(str(path))  # type: ignore[attr-defined]
    elif platform.system() == "Darwin":
        subprocess.Popen(["open", str(path)])
    else:
        subprocess.Popen(["xdg-open", str(path)])


def run_gui(config_path: Path, logger: logging.Logger) -> None:
    """Lance la fenêtre principale Tkinter en français."""
    import tkinter as tk
    from tkinter import messagebox, ttk

    config = AgentConfig.load(config_path)
    config.ensure_directories()

    cmd_queue: "queue.Queue[tuple[str, dict]]" = queue.Queue()
    evt_queue: "queue.Queue[tuple[str, object]]" = queue.Queue()

    worker = AgentWorkerThread(
        config_path=config_path,
        logger=logger,
        command_queue=cmd_queue,
        event_queue=evt_queue,
    )
    worker.start()

    root = tk.Tk()
    root.title(f"{APP_NAME} — v{__version__}")
    root.geometry("580x500")
    root.resizable(False, False)

    style = ttk.Style(root)
    if "vista" in style.theme_names():
        style.theme_use("vista")
    elif "clam" in style.theme_names():
        style.theme_use("clam")

    main = ttk.Frame(root, padding=16)
    main.pack(fill=tk.BOTH, expand=True)

    # En-tête
    ttk.Label(main, text=APP_NAME, font=("Segoe UI", 14, "bold")).pack(anchor=tk.W)
    ttk.Label(
        main,
        text="Collecte sécurisée des métadonnées Outlook Classic (aucun corps, aucune pièce jointe)",
        font=("Segoe UI", 9),
    ).pack(anchor=tk.W, pady=(2, 12))

    # Indicateurs d'état
    status_frame = ttk.LabelFrame(main, text="État en temps réel", padding=12)
    status_frame.pack(fill=tk.X, pady=(0, 12))

    vars_map = {
        "agent": tk.StringVar(value="En attente"),
        "outlook": tk.StringVar(value="Non vérifié"),
        "server": tk.StringVar(value="Non connecté"),
        "mailboxes": tk.StringVar(value="0"),
        "folders": tk.StringVar(value="0"),
        "messages": tk.StringVar(value="0"),
        "pending": tk.StringVar(value="0"),
        "last_sync": tk.StringVar(value="Jamais"),
    }

    rows = [
        ("Statut de l'agent :", "agent"),
        ("Statut d'Outlook Classic :", "outlook"),
        ("Connexion au site :", "server"),
        ("Boîtes détectées :", "mailboxes"),
        ("Dossiers détectés :", "folders"),
        ("Messages examinés :", "messages"),
        ("Événements en attente :", "pending"),
        ("Dernière synchronisation :", "last_sync"),
    ]
    for idx, (label, key) in enumerate(rows):
        ttk.Label(status_frame, text=label, width=28).grid(row=idx, column=0, sticky=tk.W, pady=2)
        ttk.Label(status_frame, textvariable=vars_map[key], font=("Segoe UI", 9, "bold")).grid(
            row=idx, column=1, sticky=tk.W, pady=2
        )

    # Boutons d'action demandés
    btn_frame = ttk.LabelFrame(main, text="Actions", padding=12)
    btn_frame.pack(fill=tk.X, pady=(0, 12))

    ttk.Button(
        btn_frame,
        text="Détecter les boîtes",
        command=lambda: cmd_queue.put(("detect_mailboxes", {})),
    ).grid(row=0, column=0, padx=(0, 8), pady=4, sticky=tk.EW)

    ttk.Button(
        btn_frame,
        text="Découvrir les dossiers",
        command=lambda: cmd_queue.put(("discover_folders", {})),
    ).grid(row=0, column=1, padx=(0, 8), pady=4, sticky=tk.EW)

    ttk.Button(
        btn_frame,
        text="Synchroniser maintenant",
        command=lambda: cmd_queue.put(("sync_now", {})),
    ).grid(row=0, column=2, pady=4, sticky=tk.EW)

    ttk.Button(
        btn_frame,
        text="Tester la connexion",
        command=lambda: cmd_queue.put(("test_connection", {})),
    ).grid(row=1, column=0, padx=(0, 8), pady=4, sticky=tk.EW)

    ttk.Button(
        btn_frame,
        text="Ouvrir les journaux",
        command=lambda: _open_path_in_os(config.log_dir),
    ).grid(row=1, column=1, padx=(0, 8), pady=4, sticky=tk.EW)

    def open_settings() -> None:
        win = tk.Toplevel(root)
        win.title("Paramètres TLMail Tracking")
        win.geometry("460x360")
        win.transient(root)
        win.grab_set()

        frm = ttk.Frame(win, padding=14)
        frm.pack(fill=tk.BOTH, expand=True)

        url_var = tk.StringVar(value=config.server_url)
        name_var = tk.StringVar(value=config.display_name)
        interval_var = tk.StringVar(value=str(config.sync_interval_minutes))
        installation_id_var = tk.StringVar(value=config.installation_id)
        agent_token_var = tk.StringVar(value="")
        key_var = tk.StringVar(value="")

        ttk.Label(frm, text="URL HTTPS du site TLMail Tracking :").pack(anchor=tk.W)
        ttk.Entry(frm, textvariable=url_var).pack(fill=tk.X, pady=(0, 8))

        ttk.Label(frm, text="Nom affiché du poste :").pack(anchor=tk.W)
        ttk.Entry(frm, textvariable=name_var).pack(fill=tk.X, pady=(0, 8))

        ttk.Label(frm, text="Intervalle de synchronisation (minutes) :").pack(anchor=tk.W)
        ttk.Entry(frm, textvariable=interval_var).pack(fill=tk.X, pady=(0, 8))

        ttk.Label(frm, text="Identifiant d'installation (créé dans le dashboard) :").pack(anchor=tk.W)
        ttk.Entry(frm, textvariable=installation_id_var).pack(fill=tk.X, pady=(0, 8))

        ttk.Label(frm, text="Jeton individuel de l'agent (créé dans le dashboard) :").pack(anchor=tk.W)
        ttk.Entry(frm, textvariable=agent_token_var, show="*").pack(fill=tk.X, pady=(0, 8))

        ttk.Label(frm, text="Clé d'enrôlement globale (optionnelle) :").pack(anchor=tk.W)
        ttk.Entry(frm, textvariable=key_var, show="*").pack(fill=tk.X, pady=(0, 12))

        def save() -> None:
            try:
                interval_val = int(interval_var.get().strip())
            except ValueError:
                messagebox.showerror("Erreur", "L'intervalle doit être un nombre entier.", parent=win)
                return
            cmd_queue.put(
                (
                    "save_config",
                    {
                        "server_url": url_var.get().strip(),
                        "display_name": name_var.get().strip(),
                        "sync_interval_minutes": interval_val,
                        "installation_id": installation_id_var.get().strip(),
                        "agent_token": agent_token_var.get().strip(),
                        "enrollment_key": key_var.get().strip(),
                    },
                )
            )
            win.destroy()

        ttk.Button(frm, text="Enregistrer", command=save).pack(side=tk.RIGHT)

    ttk.Button(btn_frame, text="Paramètres", command=open_settings).grid(row=1, column=2, pady=4, sticky=tk.EW)

    for col in range(3):
        btn_frame.columnconfigure(col, weight=1)

    # Journal rapide
    info_var = tk.StringVar(value="Prêt. Cliquez sur « Tester la connexion » ou « Synchroniser maintenant ».")
    ttk.Label(main, textvariable=info_var, wraplength=540, foreground="#334155").pack(anchor=tk.W)

    def poll_events() -> None:
        while True:
            try:
                kind, data = evt_queue.get_nowait()
            except queue.Empty:
                break
            if kind == "snapshot" and isinstance(data, AgentSnapshot):
                vars_map["agent"].set(data.agent_status)
                vars_map["outlook"].set(data.outlook_status)
                vars_map["server"].set(data.server_status)
                vars_map["mailboxes"].set(str(data.detected_mailboxes))
                vars_map["folders"].set(str(data.detected_folders))
                vars_map["messages"].set(str(data.examined_messages))
                vars_map["pending"].set(str(data.pending_events))
                vars_map["last_sync"].set(data.last_sync_at or "Jamais")
            elif kind == "message":
                level, text = data  # type: ignore[misc]
                info_var.set(str(text))
                if level == "error":
                    logger.warning("GUI message erreur : %s", text)
        root.after(250, poll_events)

    def on_close() -> None:
        worker.stop()
        root.destroy()

    root.protocol("WM_DELETE_WINDOW", on_close)
    root.after(250, poll_events)
    root.mainloop()
