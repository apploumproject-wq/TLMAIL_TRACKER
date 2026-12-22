"""Configuration des journaux rotatifs avec masquage automatique des secrets."""

from __future__ import annotations

import logging
import re
from logging.handlers import RotatingFileHandler
from pathlib import Path

_SECRET_PATTERNS = [
    re.compile(r"(Bearer\s+)[A-Za-z0-9._\-]+", re.IGNORECASE),
    re.compile(r"(tlm_ag_[A-Za-z0-9._\-]+)", re.IGNORECASE),
    re.compile(r"(x-enrollment-key['\"]?\s*[:=]\s*['\"]?)([^'\"\s,}]+)", re.IGNORECASE),
    re.compile(r"(\"token\"\s*:\s*\")([^\"]+)(\")", re.IGNORECASE),
]


def redact_secrets(message: str) -> str:
    """Remplace tout jeton ou clé d'enrôlement potentiellement présent dans un message."""
    sanitized = message
    sanitized = _SECRET_PATTERNS[0].sub(r"\1[MASQUÉ]", sanitized)
    sanitized = _SECRET_PATTERNS[1].sub("[JETON_AGENT_MASQUÉ]", sanitized)
    sanitized = _SECRET_PATTERNS[2].sub(r"\1[MASQUÉ]", sanitized)
    sanitized = _SECRET_PATTERNS[3].sub(r"\1[MASQUÉ]\3", sanitized)
    return sanitized


class _RedactingFormatter(logging.Formatter):
    def format(self, record: logging.LogRecord) -> str:
        formatted = super().format(record)
        return redact_secrets(formatted)


def setup_logging(log_file: Path, level: int = logging.INFO) -> logging.Logger:
    """Initialise le journal rotatif (5 Mo x 3 fichiers) sans jamais exposer de secret."""
    log_file.parent.mkdir(parents=True, exist_ok=True)
    logger = logging.getLogger("tlmt_agent")
    logger.setLevel(level)
    logger.handlers.clear()

    formatter = _RedactingFormatter(
        fmt="%(asctime)s | %(levelname)-7s | %(name)s | %(message)s",
        datefmt="%Y-%m-%d %H:%M:%S",
    )

    file_handler = RotatingFileHandler(
        filename=str(log_file),
        maxBytes=5 * 1024 * 1024,
        backupCount=3,
        encoding="utf-8",
    )
    file_handler.setFormatter(formatter)
    logger.addHandler(file_handler)

    return logger
