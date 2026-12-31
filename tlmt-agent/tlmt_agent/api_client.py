"""Client API REST HTTPS JSON conforme à `docs/API_AGENT.md` de TLMail Tracking.

Utilise exclusivement la bibliothèque standard (`urllib.request`, `ssl`, `json`)
afin de limiter les dépendances embarquées dans `TLMT-Agent.exe`.
"""

from __future__ import annotations

import json
import ssl
import urllib.error
import urllib.request
from typing import Any, Optional

from . import USER_AGENT
from .config import normalize_server_url
from .models import ServerConfig, ServerMailboxConfig

FORBIDDEN_CONTENT_KEYS = {
    "body",
    "htmlbody",
    "textbody",
    "bodypreview",
    "attachments",
    "attachmentdata",
    "rawmime",
    "eml",
}


class ApiError(RuntimeError):
    """Erreur retournée par l'API TLMail Tracking."""

    def __init__(self, message: str, *, status_code: Optional[int] = None, transient: bool = False) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.transient = transient


def _assert_no_forbidden_keys(value: Any, depth: int = 0) -> None:
    """Garde-fou côté agent : interdit l'envoi accidentel de corps ou pièces jointes."""
    if depth > 6 or value is None:
        return
    if isinstance(value, list):
        for item in value:
            _assert_no_forbidden_keys(item, depth + 1)
        return
    if isinstance(value, dict):
        for key, val in value.items():
            if str(key).lower() in FORBIDDEN_CONTENT_KEYS:
                raise ValueError(
                    f"Champ confidentiel interdit détecté côté agent : '{key}'. Envoi annulé."
                )
            _assert_no_forbidden_keys(val, depth + 1)


class TLMailApiClient:
    """Client HTTP/HTTPS pour les 5 endpoints documentés de TLMail Tracking."""

    def __init__(
        self,
        server_url: str,
        *,
        installation_id: str,
        timeout_seconds: int = 30,
        allow_insecure_localhost: bool = False,
        verify_tls: bool = True,
    ) -> None:
        self.server_url = normalize_server_url(
            server_url,
            allow_insecure_localhost=allow_insecure_localhost,
        )
        self.installation_id = installation_id.strip()
        self.timeout_seconds = timeout_seconds
        self._ssl_ctx = (
            ssl.create_default_context()
            if verify_tls
            else ssl._create_unverified_context()
        )

    def _request_json(
        self,
        method: str,
        path: str,
        *,
        token: Optional[str] = None,
        payload: Optional[dict] = None,
        extra_headers: Optional[dict[str, str]] = None,
        timeout_seconds: Optional[int] = None,
    ) -> tuple[int, dict]:
        url = f"{self.server_url}{path}"
        headers: dict[str, str] = {
            "Accept": "application/json",
            "User-Agent": USER_AGENT,
        }
        if token:
            headers["Authorization"] = f"Bearer {token}"
            headers["X-Installation-Id"] = self.installation_id
        if extra_headers:
            headers.update(extra_headers)

        data: Optional[bytes] = None
        if payload is not None:
            _assert_no_forbidden_keys(payload)
            headers["Content-Type"] = "application/json; charset=utf-8"
            data = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")

        req = urllib.request.Request(url=url, data=data, headers=headers, method=method)

        try:
            with urllib.request.urlopen(
                req,
                timeout=timeout_seconds or self.timeout_seconds,
                context=self._ssl_ctx if url.startswith("https://") else None,
            ) as resp:
                raw = resp.read().decode("utf-8", errors="replace")
                body = json.loads(raw) if raw.strip() else {}
                return int(resp.status), body
        except urllib.error.HTTPError as exc:
            raw = ""
            try:
                raw = exc.read().decode("utf-8", errors="replace")
            except Exception:
                pass
            detail = f"HTTP {exc.code}"
            try:
                parsed = json.loads(raw)
                if isinstance(parsed, dict) and parsed.get("error"):
                    detail = f"HTTP {exc.code} : {parsed['error']}"
            except Exception:
                if raw.strip():
                    detail = f"HTTP {exc.code} : {raw.strip()[:200]}"
            transient = exc.code >= 500 or exc.code == 429 or exc.code == 408
            raise ApiError(detail, status_code=exc.code, transient=transient) from exc
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            raise ApiError(f"Réseau indisponible : {exc}", status_code=None, transient=True) from exc
        except json.JSONDecodeError as exc:
            raise ApiError(f"Réponse JSON invalide du serveur : {exc}", transient=True) from exc

    # ------------------------------------------------------------------
    # Endpoints publics / d'enrôlement
    # ------------------------------------------------------------------
    def check_health(self) -> dict:
        _, body = self._request_json("GET", "/api/health")
        return body

    def register(
        self,
        *,
        hostname: str,
        display_name: str,
        windows_user: Optional[str] = None,
        outlook_version: Optional[str] = None,
        agent_version: str = "1.0.0",
        enrollment_key: Optional[str] = None,
    ) -> dict:
        payload = {
            "installationId": self.installation_id,
            "hostname": hostname[:150],
            "displayName": display_name[:150],
            "windowsUser": (windows_user or None),
            "outlookVersion": (outlook_version or None),
            "agentVersion": agent_version[:40],
        }
        headers = {"x-enrollment-key": enrollment_key.strip()} if enrollment_key else None
        _, body = self._request_json(
            "POST",
            "/api/agent/register",
            payload=payload,
            extra_headers=headers,
        )
        return body

    # ------------------------------------------------------------------
    # Endpoints authentifiés par jeton d'agent + X-Installation-Id
    # ------------------------------------------------------------------
    def get_config(self, token: str) -> ServerConfig:
        _, body = self._request_json("GET", "/api/agent/config", token=token)
        mailboxes: list[ServerMailboxConfig] = []
        for item in body.get("mailboxes", []):
            mailboxes.append(
                ServerMailboxConfig(
                    email=str(item.get("email", "")).strip().lower(),
                    company_name=str(item.get("companyName", "")),
                    monitoring_enabled=bool(item.get("monitoringEnabled", False)),
                    monitored_folders=[str(p) for p in item.get("monitoredFolders", [])],
                    excluded_folders=[str(p) for p in item.get("excludedFolders", [])],
                )
            )
        return ServerConfig(
            server_time=str(body.get("serverTime", "")),
            mailboxes=mailboxes,
        )

    def send_discovery(self, token: str, mailboxes_payload: list[dict]) -> dict:
        _, body = self._request_json(
            "POST",
            "/api/agent/discovery",
            token=token,
            payload={"mailboxes": mailboxes_payload},
            timeout_seconds=max(self.timeout_seconds, 60),
        )
        return body

    def send_sync(self, token: str, sync_payload: dict) -> tuple[int, dict]:
        # Les écritures D1 peuvent prendre plus longtemps que les lectures de statut.
        # Un délai dédié évite de déclarer hors ligne un serveur simplement lent.
        return self._request_json(
            "POST",
            "/api/agent/sync",
            token=token,
            payload=sync_payload,
            timeout_seconds=max(self.timeout_seconds, 90),
        )

    def get_status(self, token: str) -> dict:
        _, body = self._request_json("GET", "/api/agent/status", token=token)
        return body

    def get_next_command(self, token: str) -> Optional[dict]:
        _, body = self._request_json("GET", "/api/agent/commands/next", token=token)
        command = body.get("command")
        return command if isinstance(command, dict) else None

    def complete_command(self, token: str, command_id: str, *, success: bool, message: str) -> None:
        self._request_json(
            "POST",
            f"/api/agent/commands/{command_id}/complete",
            token=token,
            payload={"success": success, "message": message[:500]},
        )
