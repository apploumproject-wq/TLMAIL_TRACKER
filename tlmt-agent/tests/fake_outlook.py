"""Simulateur Outlook Classic minimal pour tester toute la logique sans COM réel."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Optional

from tlmt_agent.config import is_excluded_by_default
from tlmt_agent.models import DetectedFolder, DetectedMailbox, ObservedMessageMeta
from tlmt_agent.reconciliation import compute_message_fingerprint


@dataclass
class FakeMessage:
    internet_message_id: Optional[str]
    pr_search_key: Optional[str]
    entry_id: str
    received_at: str
    folder_path: str


@dataclass
class FakeStore:
    store_id: str
    store_name: str
    smtp_address: Optional[str]
    store_type: str = "primary_exchange"
    is_available: bool = True
    is_archive: bool = False
    resolution_method: str = "account_smtp"
    folders: list[tuple[str, str, Optional[str]]] = field(default_factory=list)
    # tuples: (external_folder_id, full_path, parent_folder_id)
    messages: list[FakeMessage] = field(default_factory=list)


class FakeOutlookBackend:
    """Implémente le protocole `OutlookBackend` en mémoire."""

    def __init__(self, stores: list[FakeStore], version: str = "Outlook Classic 16.0") -> None:
        self.stores = stores
        self.version = version

    def get_outlook_version(self) -> Optional[str]:
        return self.version

    def list_mailboxes(self, *, include_archives: bool = False) -> list[DetectedMailbox]:
        out: list[DetectedMailbox] = []
        for st in self.stores:
            if st.is_archive and not include_archives:
                continue
            out.append(
                DetectedMailbox(
                    store_id=st.store_id,
                    store_name=st.store_name,
                    smtp_address=st.smtp_address,
                    store_type="archive" if st.is_archive else st.store_type,
                    is_available=st.is_available,
                    is_archive=st.is_archive,
                    resolution_method=st.resolution_method,
                )
            )
        return out

    def _find_store(self, store_id: str) -> FakeStore:
        for st in self.stores:
            if st.store_id == store_id:
                return st
        raise RuntimeError(f"Store introuvable : {store_id}")

    def discover_folders(self, mailbox: DetectedMailbox) -> list[DetectedFolder]:
        st = self._find_store(mailbox.store_id)
        email = (mailbox.smtp_address or "").strip().lower()
        out: list[DetectedFolder] = []
        for ext_id, full_path, parent_id in st.folders:
            name = full_path.split("/")[-1]
            count = sum(1 for m in st.messages if m.folder_path == full_path)
            out.append(
                DetectedFolder(
                    mailbox_email=email,
                    external_folder_id=ext_id,
                    parent_folder_id=parent_id,
                    name=name,
                    full_path=full_path,
                    current_message_count=count,
                    is_technical_or_archive=is_excluded_by_default(full_path),
                )
            )
        return out

    def scan_folder_messages(
        self,
        mailbox: DetectedMailbox,
        folder: DetectedFolder,
        *,
        batch_size: int = 200,
    ) -> list[ObservedMessageMeta]:
        del batch_size
        st = self._find_store(mailbox.store_id)
        email = (mailbox.smtp_address or "").strip().lower()
        out: list[ObservedMessageMeta] = []
        for msg in st.messages:
            if msg.folder_path != folder.full_path:
                continue
            fp = compute_message_fingerprint(
                email,
                internet_message_id=msg.internet_message_id,
                pr_search_key=msg.pr_search_key,
                entry_id=msg.entry_id,
                received_at=msg.received_at,
            )
            out.append(
                ObservedMessageMeta(
                    mailbox_email=email,
                    folder_path=folder.full_path,
                    entry_id=msg.entry_id,
                    store_id=st.store_id,
                    pr_search_key=msg.pr_search_key,
                    internet_message_id=msg.internet_message_id,
                    received_at=msg.received_at,
                    fingerprint=fp,
                )
            )
        return out
