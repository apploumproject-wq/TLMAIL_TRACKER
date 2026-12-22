"""Gestion de la configuration locale de TLMT Windows Agent."""

from __future__ import annotations

import json
import os
import platform
import socket
import uuid
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Optional
from urllib.parse import urlparse

DEFAULT_SYNC_INTERVAL_MINUTES = 30
DEFAULT_BATCH_SIZE = 200
DEFAULT_REQUEST_TIMEOUT_SECONDS = 30
DEFAULT_RETRY_BASE_SECONDS = 30
DEFAULT_RETRY_MAX_SECONDS = 1800

DEFAULT_EXCLUDED_FOLDER_PATTERNS = [
    "archive en ligne",
    "online archive",
    "in-place archive",
    "problèmes de synchronisation",
    "sync issues",
    "conflits",
    "conflicts",
    "échecs locaux",
    "local failures",
    "échecs de serveur",
    "server failures",
    "courrier indésirable",
    "junk email",
    "spam",
    "éléments supprimés",
    "deleted items",
    "corbeille",
    "trash",
    "boîte d'envoi",
    "outbox",
    "brouillons",
    "drafts",
    "flux rss",
    "rss feeds",
    "rss subscriptions",
    "calendrier",
    "calendar",
    "contacts",
    "tâches",
    "tasks",
    "journal",
    "notes",
    "historique des conversations",
    "conversation history",
    "quick step settings",
    "paramètres d'action rapide",
    "yammer root",
    "externalcontacts",
]


def default_data_dir() -> Path:
    """Retourne le dossier applicatif local (Windows: %LOCALAPPDATA%\\TLMT-Agent)."""
    if platform.system() == "Windows":
        base = os.environ.get("LOCALAPPDATA") or os.environ.get("APPDATA")
        if base:
            return Path(base) / "TLMT-Agent"
    return Path.home() / ".local" / "share" / "tlmt-agent"


def normalize_server_url(raw_url: str, *, allow_insecure_localhost: bool = False) -> str:
    """Valide et normalise l'URL de TLMail Tracking (HTTPS obligatoire hors localhost)."""
    url = raw_url.strip().rstrip("/")
    if not url:
        raise ValueError("L'URL du serveur TLMail Tracking est requise.")
    parsed = urlparse(url)
    if parsed.scheme not in ("https", "http") or not parsed.netloc:
        raise ValueError("URL invalide. Utilisez un format tel que https://tracking.exemple.fr.")
    is_local = parsed.hostname in ("127.0.0.1", "localhost", "::1")
    if parsed.scheme == "http" and not (allow_insecure_localhost and is_local):
        raise ValueError(
            "HTTPS est obligatoire pour communiquer avec TLMail Tracking "
            "(HTTP autorisé uniquement en test local localhost/127.0.0.1)."
        )
    return url


def is_excluded_by_default(folder_path_or_name: str) -> bool:
    """Indique si un dossier correspond à un dossier technique ou une archive par défaut."""
    low = folder_path_or_name.strip().lower().replace("\\", "/")
    segments = [seg.strip() for seg in low.split("/") if seg.strip()]
    for pattern in DEFAULT_EXCLUDED_FOLDER_PATTERNS:
        if any(seg == pattern or pattern in seg for seg in segments):
            return True
    return False


@dataclass
class AgentConfig:
    """Paramètres persistés dans config.json (sans aucun jeton en clair)."""

    server_url: str = "https://tracking.example.fr"
    installation_id: str = field(default_factory=lambda: f"win-{uuid.uuid4()}")
    display_name: str = field(default_factory=lambda: socket.gethostname())
    sync_interval_minutes: int = DEFAULT_SYNC_INTERVAL_MINUTES
    batch_size: int = DEFAULT_BATCH_SIZE
    request_timeout_seconds: int = DEFAULT_REQUEST_TIMEOUT_SECONDS
    retry_base_seconds: int = DEFAULT_RETRY_BASE_SECONDS
    retry_max_seconds: int = DEFAULT_RETRY_MAX_SECONDS
    process_online_archives: bool = False
    allow_insecure_localhost: bool = False
    verify_tls: bool = True
    max_items_per_sync_batch: int = 1000
    data_dir: str = field(default_factory=lambda: str(default_data_dir()))

    @property
    def data_path(self) -> Path:
        return Path(self.data_dir)

    @property
    def db_path(self) -> Path:
        return self.data_path / "tlmt_agent_state.sqlite"

    @property
    def log_dir(self) -> Path:
        return self.data_path / "logs"

    @property
    def log_file(self) -> Path:
        return self.log_dir / "tlmt-agent.log"

    def ensure_directories(self) -> None:
        self.data_path.mkdir(parents=True, exist_ok=True)
        self.log_dir.mkdir(parents=True, exist_ok=True)

    def validate(self) -> None:
        self.server_url = normalize_server_url(
            self.server_url,
            allow_insecure_localhost=self.allow_insecure_localhost,
        )
        if not self.installation_id.strip() or len(self.installation_id.strip()) < 3:
            raise ValueError("installation_id invalide (minimum 3 caractères).")
        self.sync_interval_minutes = max(5, min(int(self.sync_interval_minutes), 1440))
        self.batch_size = max(20, min(int(self.batch_size), 1000))
        self.request_timeout_seconds = max(5, min(int(self.request_timeout_seconds), 120))
        self.max_items_per_sync_batch = max(50, min(int(self.max_items_per_sync_batch), 4000))

    @classmethod
    def load(cls, config_path: Optional[Path] = None) -> "AgentConfig":
        path = config_path or (default_data_dir() / "config.json")
        if not path.exists():
            cfg = cls()
            cfg.data_dir = str(path.parent)
            return cfg
        raw = json.loads(path.read_text(encoding="utf-8"))
        allowed = {f.name for f in cls.__dataclass_fields__.values()}  # type: ignore[attr-defined]
        filtered = {k: v for k, v in raw.items() if k in allowed}
        cfg = cls(**filtered)
        if "data_dir" not in filtered:
            cfg.data_dir = str(path.parent)
        return cfg

    def save(self, config_path: Optional[Path] = None) -> Path:
        self.validate()
        path = config_path or (self.data_path / "config.json")
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(
            json.dumps(asdict(self), indent=2, ensure_ascii=False),
            encoding="utf-8",
        )
        return path
