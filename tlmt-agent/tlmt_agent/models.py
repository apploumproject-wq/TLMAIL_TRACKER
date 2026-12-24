"""Modèles de données stricts de TLMT Windows Agent.

Garantie de confidentialité : aucun modèle ne transporte de corps de message,
de pièce jointe, de texte brut HTML ou de contenu confidentiel.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Optional


@dataclass(frozen=True)
class DetectedMailbox:
    """Boîte / magasin Outlook Classic détecté localement."""

    store_id: str
    store_name: str
    smtp_address: Optional[str]
    store_type: str  # primary_exchange | shared_exchange | pst | imap | pop | archive | other
    is_available: bool
    is_archive: bool
    resolution_method: str  # account_smtp | exchange_primary | pr_smtp | store_name | unresolved


@dataclass(frozen=True)
class DetectedFolder:
    """Dossier Outlook Classic détecté lors de la découverte récursive."""

    mailbox_email: str
    external_folder_id: str
    parent_folder_id: Optional[str]
    name: str
    full_path: str
    current_message_count: int
    is_technical_or_archive: bool = False


@dataclass(frozen=True)
class ObservedMessageMeta:
    """Métadonnées techniques strictes d'un message (aucun corps, aucune pièce jointe)."""

    mailbox_email: str
    folder_path: str
    entry_id: Optional[str]
    store_id: Optional[str]
    pr_search_key: Optional[str]
    internet_message_id: Optional[str]
    received_at: Optional[str]
    fingerprint: str
    sender_email: Optional[str] = None
    subject: Optional[str] = None


@dataclass
class ServerMailboxConfig:
    """Configuration de surveillance reçue depuis TLMail Tracking."""

    email: str
    company_name: str
    monitoring_enabled: bool
    monitored_folders: list[str] = field(default_factory=list)
    excluded_folders: list[str] = field(default_factory=list)


@dataclass
class ServerConfig:
    """Réponse complète de GET /api/agent/config."""

    server_time: str
    mailboxes: list[ServerMailboxConfig] = field(default_factory=list)

    def find_mailbox(self, email: str) -> Optional[ServerMailboxConfig]:
        needle = email.strip().lower()
        for mb in self.mailboxes:
            if mb.email.strip().lower() == needle:
                return mb
        return None


@dataclass
class SyncBatchPlan:
    """Résultat du rapprochement entre observations locales précédentes et actuelles."""

    mailbox_email: str
    folders: list[dict]
    new_messages: list[dict]
    moved_messages: list[dict]
    present_messages: list[dict]
    missing_messages: list[dict]
    updated_observations: list[ObservedMessageMeta]
    examined_count: int
    already_known_count: int
    missing_from_monitored_count: int
    is_initial_baseline: bool


@dataclass
class AgentSnapshot:
    """État résumé pour l'interface Windows."""

    agent_status: str = "En attente"
    outlook_status: str = "Non vérifié"
    server_status: str = "Non connecté"
    detected_mailboxes: int = 0
    detected_folders: int = 0
    examined_messages: int = 0
    pending_events: int = 0
    last_sync_at: Optional[str] = None
    last_error: Optional[str] = None
