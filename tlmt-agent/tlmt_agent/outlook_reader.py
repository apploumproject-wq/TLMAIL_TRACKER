"""Lecture en lecture seule d'Outlook Classic via COM Windows (pywin32).

Contraintes respectées :
- Uniquement Outlook Classic (COM MAPI). Non compatible avec le « nouvel Outlook ».
- Ne lit jamais les corps de messages (`Body`, `HTMLBody`, `RTFBody`) ni les pièces jointes.
- Utilise `Folder.GetTable()` pour lire rapidement les seuls identifiants techniques.
- Ne modifie, ne crée et ne déplace aucun message ou dossier.
- Mono-thread COM STA (`CoInitialize` / `CoUninitialize` dans le thread ouvrier unique).
"""

from __future__ import annotations

import logging
import platform
import re
import time
from datetime import datetime, timezone
from typing import Optional, Protocol

from .config import is_excluded_by_default
from .models import DetectedFolder, DetectedMailbox, ObservedMessageMeta
from .reconciliation import compute_message_fingerprint

# Propriétés techniques MAPI autorisées (AUCUN tag de contenu ni de pièce jointe)
PR_SMTP_ADDRESS = "http://schemas.microsoft.com/mapi/proptag/0x39FE001E"
PR_SEARCH_KEY = "http://schemas.microsoft.com/mapi/proptag/0x300B0102"
PR_INTERNET_MESSAGE_ID = "http://schemas.microsoft.com/mapi/proptag/0x1035001F"
PR_MESSAGE_DELIVERY_TIME = "http://schemas.microsoft.com/mapi/proptag/0x0E060040"
PR_SENDER_SMTP_ADDRESS = "http://schemas.microsoft.com/mapi/proptag/0x5D01001F"
PR_SENDER_EMAIL_ADDRESS = "http://schemas.microsoft.com/mapi/proptag/0x0C1F001F"
PR_SUBJECT = "http://schemas.microsoft.com/mapi/proptag/0x0037001F"
PR_STORE_ENTRYID = "http://schemas.microsoft.com/mapi/proptag/0x0FFB0102"
PR_EMAIL_ADDRESS = "http://schemas.microsoft.com/mapi/proptag/0x3003001E"
PR_MAILBOX_OWNER_ENTRYID = "http://schemas.microsoft.com/mapi/proptag/0x661B0102"
PR_DISPLAY_NAME = "http://schemas.microsoft.com/mapi/proptag/0x3001001F"

# Constantes OlExchangeStoreType
OL_PRIMARY_EXCHANGE_MAILBOX = 0
OL_EXCHANGE_MAILBOX = 1
OL_EXCHANGE_PUBLIC_FOLDER = 2
OL_NOT_EXCHANGE = 3
OL_ADDITIONAL_EXCHANGE_MAILBOX = 4

# Constante OlItemType
OL_MAIL_ITEM = 0
OL_FOLDER_MAIL_ITEM = 0

_EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
_ARCHIVE_KEYWORDS = (
    "archive en ligne",
    "online archive",
    "in-place archive",
    "archive -",
    "boîte d'archivage",
    "boite d'archivage",
)


class OutlookUnavailableError(RuntimeError):
    """Outlook Classic est indisponible, fermé ou inaccessible via COM."""


class OutlookBackend(Protocol):
    """Interface abstraite permettant de tester la logique sans Outlook réel."""

    def get_outlook_version(self) -> Optional[str]: ...

    def list_mailboxes(self, *, include_archives: bool = False) -> list[DetectedMailbox]: ...

    def discover_folders(self, mailbox: DetectedMailbox) -> list[DetectedFolder]: ...


    def scan_folder_messages(
        self,
        mailbox: DetectedMailbox,
        folder: DetectedFolder,
        *,
        batch_size: int = 200,
    ) -> list[ObservedMessageMeta]: ...


def _to_hex(raw: object) -> Optional[str]:
    if raw is None:
        return None
    if isinstance(raw, (bytes, bytearray, memoryview)):
        return bytes(raw).hex().upper()
    if isinstance(raw, str):
        cleaned = raw.strip()
        return cleaned if cleaned else None
    return str(raw)


def _format_iso_utc(raw: object) -> Optional[str]:
    if raw is None:
        return None
    if isinstance(raw, datetime):
        dt = raw if raw.tzinfo is not None else raw.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")
    text = str(raw).strip()
    if not text:
        return None
    try:
        dt = datetime.fromisoformat(text.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")
    except ValueError:
        return None


def _looks_like_archive_store(display_name: str, exchange_store_type: Optional[int]) -> bool:
    low = (display_name or "").strip().lower()
    if any(k in low for k in _ARCHIVE_KEYWORDS):
        return True
    if exchange_store_type == OL_EXCHANGE_PUBLIC_FOLDER:
        return True
    return False


def _extract_email_if_valid(candidate: object) -> Optional[str]:
    if not isinstance(candidate, str):
        return None
    cleaned = candidate.strip().lower()
    return cleaned if _EMAIL_RE.match(cleaned) else None


class OutlookClassicReader:
    """Adaptateur COM Windows réel pour Outlook Classic (nécessite pywin32)."""

    def __init__(self, logger: Optional[logging.Logger] = None) -> None:
        self._logger = logger or logging.getLogger("tlmt_agent.outlook")
        self._com_initialized = False
        self._pythoncom = None
        self._win32com = None
        self._outlook = None
        self._namespace = None
        self._folder_cache: dict[tuple[str, str], object] = {}
        # Cache local pour éviter une relecture COM de chaque message à chaque scan de 5 min.
        # Les résultats complets restent en cache ; les résultats partiels sont retentés après 30 min.
        self._metadata_fallback_cache: dict[
            tuple[str, str], tuple[float, tuple[Optional[str], Optional[str], Optional[str]]]
        ] = {}

    def _ensure_com(self) -> None:
        if platform.system() != "Windows":
            raise OutlookUnavailableError(
                "La lecture Outlook Classic via COM nécessite Windows et pywin32."
            )
        if self._pythoncom is None or self._win32com is None:
            try:
                import pythoncom  # type: ignore[import-not-found]
                import win32com.client  # type: ignore[import-not-found]
            except ImportError as exc:
                raise OutlookUnavailableError(
                    "Module pywin32 manquant. Installez les dépendances Windows."
                ) from exc
            self._pythoncom = pythoncom
            self._win32com = win32com

        if not self._com_initialized:
            self._pythoncom.CoInitialize()
            self._com_initialized = True

        if self._outlook is None:
            try:
                # Tente d'abord une instance déjà ouverte pour ne pas forcer un démarrage lent
                self._outlook = self._win32com.client.GetActiveObject("Outlook.Application")
            except Exception:
                try:
                    self._outlook = self._win32com.client.Dispatch("Outlook.Application")
                except Exception as exc:
                    raise OutlookUnavailableError(
                        f"Impossible de joindre Outlook Classic : {exc}"
                    ) from exc

        if self._namespace is None:
            try:
                self._namespace = self._outlook.GetNamespace("MAPI")
            except Exception as exc:
                raise OutlookUnavailableError(
                    f"Espace de noms MAPI Outlook inaccessible : {exc}"
                ) from exc

    def release(self) -> None:
        """Libère proprement les références COM dans le même thread STA."""
        self._folder_cache.clear()
        self._metadata_fallback_cache.clear()
        self._namespace = None
        self._outlook = None
        if self._com_initialized and self._pythoncom is not None:
            try:
                self._pythoncom.CoUninitialize()
            except Exception:
                pass
            self._com_initialized = False

    def get_outlook_version(self) -> Optional[str]:
        self._ensure_com()
        try:
            ver = str(self._outlook.Version)
            return f"Outlook Classic {ver}"
        except Exception:
            return None

    def _build_account_smtp_by_store(self) -> dict[str, str]:
        mapping: dict[str, str] = {}
        try:
            accounts = self._namespace.Accounts
            for idx in range(1, accounts.Count + 1):
                acc = accounts.Item(idx)
                smtp = _extract_email_if_valid(getattr(acc, "SmtpAddress", None))
                delivery_store = getattr(acc, "DeliveryStore", None)
                store_id = getattr(delivery_store, "StoreID", None) if delivery_store else None
                if smtp and store_id:
                    mapping[str(store_id)] = smtp
        except Exception as exc:
            self._logger.debug("Impossible de lire Session.Accounts : %s", exc)
        return mapping

    def _resolve_store_smtp(
        self,
        store: object,
        store_name: str,
        store_id: str,
        account_map: dict[str, str],
    ) -> tuple[Optional[str], str]:
        # 1. Correspondance directe via Session.Accounts
        if store_id in account_map:
            return account_map[store_id], "account_smtp"

        # 2. Propriété Exchange GetRootFolder / propriétaire (AddressEntry.GetExchangeUser)
        try:
            owner = getattr(store, "PropertyAccessor", None)
            if owner is not None:
                try:
                    raw_smtp = owner.GetProperty(PR_SMTP_ADDRESS)
                    email = _extract_email_if_valid(raw_smtp)
                    if email:
                        return email, "pr_smtp"
                except Exception:
                    pass
                try:
                    owner_eid = owner.GetProperty(PR_MAILBOX_OWNER_ENTRYID)
                    if owner_eid:
                        hex_eid = _to_hex(owner_eid)
                        if hex_eid:
                            ae = self._namespace.GetAddressEntryFromID(hex_eid)
                            ex_user = ae.GetExchangeUser() if ae else None
                            if ex_user is not None:
                                email = _extract_email_if_valid(
                                    getattr(ex_user, "PrimarySmtpAddress", None)
                                )
                                if email:
                                    return email, "exchange_primary"
                except Exception:
                    pass
        except Exception:
            pass

        # 3. Correspondance directe par nom de magasin uniquement si c'est une adresse e-mail valide
        email_from_name = _extract_email_if_valid(store_name)
        if email_from_name:
            return email_from_name, "store_name"

        return None, "unresolved"

    def _classify_store(self, exchange_store_type: Optional[int], is_archive: bool) -> str:
        if is_archive:
            return "archive"
        if exchange_store_type == OL_PRIMARY_EXCHANGE_MAILBOX:
            return "primary_exchange"
        if exchange_store_type in (OL_EXCHANGE_MAILBOX, OL_ADDITIONAL_EXCHANGE_MAILBOX):
            return "shared_exchange"
        if exchange_store_type == OL_NOT_EXCHANGE:
            return "pst"
        return "other"

    def list_mailboxes(self, *, include_archives: bool = False) -> list[DetectedMailbox]:
        self._ensure_com()
        account_map = self._build_account_smtp_by_store()
        results: list[DetectedMailbox] = []
        seen_store_ids: set[str] = set()

        try:
            stores = self._namespace.Stores
            store_count = int(stores.Count)
        except Exception as exc:
            raise OutlookUnavailableError(f"Impossible de lister les magasins Outlook : {exc}") from exc

        for idx in range(1, store_count + 1):
            try:
                store = stores.Item(idx)
                store_id = str(getattr(store, "StoreID", "") or "")
                if not store_id or store_id in seen_store_ids:
                    continue
                seen_store_ids.add(store_id)

                store_name = str(getattr(store, "DisplayName", "") or "").strip()
                ex_type_raw = getattr(store, "ExchangeStoreType", None)
                ex_type = int(ex_type_raw) if ex_type_raw is not None else None
                is_archive = _looks_like_archive_store(store_name, ex_type)

                if is_archive and not include_archives:
                    self._logger.info("Archive en ligne ignorée par défaut : %s", store_name)
                    continue

                # Vérifie que le magasin est réellement accessible
                is_available = True
                try:
                    _ = store.GetRootFolder()
                except Exception:
                    is_available = False

                smtp, method = self._resolve_store_smtp(store, store_name, store_id, account_map)
                results.append(
                    DetectedMailbox(
                        store_id=store_id,
                        store_name=store_name or (smtp or "Magasin Outlook"),
                        smtp_address=smtp,
                        store_type=self._classify_store(ex_type, is_archive),
                        is_available=is_available,
                        is_archive=is_archive,
                        resolution_method=method,
                    )
                )
            except Exception as exc:
                self._logger.warning("Magasin Outlook ignoré suite à une erreur COM : %s", exc)
        return results

    def _find_store_by_id(self, store_id: str) -> object:
        self._ensure_com()
        stores = self._namespace.Stores
        for idx in range(1, int(stores.Count) + 1):
            store = stores.Item(idx)
            if str(getattr(store, "StoreID", "") or "") == store_id:
                return store
        raise OutlookUnavailableError("Magasin Outlook introuvable (profil modifié ou déconnecté).")

    def discover_folders(self, mailbox: DetectedMailbox) -> list[DetectedFolder]:
        if not mailbox.smtp_address:
            return []
        store = self._find_store_by_id(mailbox.store_id)
        root = store.GetRootFolder()
        email = mailbox.smtp_address.strip().lower()
        discovered: list[DetectedFolder] = []

        def walk(folder: object, parent_path: str, parent_id: Optional[str]) -> None:
            try:
                subfolders = folder.Folders
                count = int(subfolders.Count)
            except Exception as exc:
                self._logger.debug("Sous-dossiers inaccessibles sous '%s' : %s", parent_path, exc)
                return

            for idx in range(1, count + 1):
                try:
                    sub = subfolders.Item(idx)
                    name = str(getattr(sub, "Name", "") or "").strip()
                    if not name:
                        continue
                    folder_id = str(getattr(sub, "EntryID", "") or "")
                    full_path = f"{parent_path}/{name}" if parent_path else name
                    default_item_type = int(getattr(sub, "DefaultItemType", OL_FOLDER_MAIL_ITEM))

                    # On ignore les dossiers non-courrier (calendrier, contacts, tâches...) sauf si déjà nommés
                    msg_count = 0
                    if default_item_type == OL_FOLDER_MAIL_ITEM:
                        try:
                            msg_count = max(0, int(sub.Items.Count))
                        except Exception:
                            msg_count = 0

                    is_tech = is_excluded_by_default(full_path) or default_item_type != OL_FOLDER_MAIL_ITEM
                    self._folder_cache[(email, full_path)] = sub
                    discovered.append(
                        DetectedFolder(
                            mailbox_email=email,
                            external_folder_id=folder_id or full_path,
                            parent_folder_id=parent_id,
                            name=name,
                            full_path=full_path,
                            current_message_count=msg_count,
                            is_technical_or_archive=is_tech,
                        )
                    )
                    walk(sub, full_path, folder_id or full_path)
                except Exception as exc:
                    self._logger.debug("Dossier ignoré suite à une erreur COM : %s", exc)

        walk(root, "", None)
        return discovered

    def _get_cached_or_resolve_folder(self, mailbox: DetectedMailbox, folder: DetectedFolder) -> object:
        key = (mailbox.smtp_address.strip().lower(), folder.full_path) if mailbox.smtp_address else ("", "")
        cached = self._folder_cache.get(key)
        if cached is not None:
            return cached
        self._ensure_com()
        if folder.external_folder_id and mailbox.store_id:
            try:
                return self._namespace.GetFolderFromID(folder.external_folder_id, mailbox.store_id)
            except Exception:
                pass
        # Redécouvre l'arborescence si l'EntryID a changé
        self.discover_folders(mailbox)
        resolved = self._folder_cache.get(key)
        if resolved is None:
            raise OutlookUnavailableError(f"Dossier Outlook introuvable : {folder.full_path}")
        return resolved

    def _read_item_metadata_fallback(
        self, entry_id: Optional[str], store_id: Optional[str]
    ) -> tuple[Optional[str], Optional[str], Optional[str]]:
        """Complète les champs absents de GetTable sans lire le corps ni les pièces jointes."""
        if not entry_id or not store_id or self._namespace is None:
            return None, None, None
        cache_key = (str(store_id), str(entry_id))
        now = time.monotonic()
        cached = self._metadata_fallback_cache.get(cache_key)
        if cached is not None:
            cached_at, cached_values = cached
            if (cached_values[0] and cached_values[1]) or now - cached_at < 30 * 60:
                return cached_values
        try:
            item = self._namespace.GetItemFromID(entry_id, store_id)
        except Exception as exc:
            self._logger.debug("Lecture MAPI détaillée indisponible pour un message : %s", exc)
            self._metadata_fallback_cache[cache_key] = (now, (None, None, None))
            return None, None, None

        accessor = getattr(item, "PropertyAccessor", None)
        sender_email = None
        if accessor is not None:
            for prop in (PR_SENDER_SMTP_ADDRESS, PR_SENDER_EMAIL_ADDRESS):
                try:
                    sender_email = _extract_email_if_valid(accessor.GetProperty(prop))
                except Exception:
                    continue
                if sender_email:
                    break
        if not sender_email:
            try:
                sender_email = _extract_email_if_valid(getattr(item, "SenderEmailAddress", None))
            except Exception:
                pass
        if not sender_email:
            try:
                sender = getattr(item, "Sender", None)
                exchange_user = sender.GetExchangeUser() if sender is not None else None
                if exchange_user is not None:
                    sender_email = _extract_email_if_valid(
                        getattr(exchange_user, "PrimarySmtpAddress", None)
                    )
            except Exception:
                pass

        subject = None
        try:
            subject = str(getattr(item, "Subject", None) or "").strip()[:998] or None
        except Exception:
            pass
        if not subject and accessor is not None:
            try:
                subject = str(accessor.GetProperty(PR_SUBJECT) or "").strip()[:998] or None
            except Exception:
                pass

        received_at = None
        try:
            received_at = _format_iso_utc(getattr(item, "ReceivedTime", None))
        except Exception:
            pass
        values = (sender_email, subject, received_at)
        self._metadata_fallback_cache[cache_key] = (now, values)
        # Borne la mémoire du cache sur les boîtes volumineuses (ordre d'insertion FIFO).
        if len(self._metadata_fallback_cache) > 5000:
            self._metadata_fallback_cache.pop(next(iter(self._metadata_fallback_cache)))
        return values

    def scan_folder_messages(
        self,
        mailbox: DetectedMailbox,
        folder: DetectedFolder,
        *,
        batch_size: int = 200,
    ) -> list[ObservedMessageMeta]:
        """Lit uniquement les métadonnées techniques via MAPI GetTable (rapide, zéro contenu)."""
        if not mailbox.smtp_address:
            return []
        email = mailbox.smtp_address.strip().lower()
        com_folder = self._get_cached_or_resolve_folder(mailbox, folder)
        results: list[ObservedMessageMeta] = []

        try:
            # Outlook Classic peut refuser les filtres Jet passés à GetTable().
            # On récupère la table sans filtre, puis on ne conserve en mémoire
            # que les classes IPM.Note. Aucun corps ni aucune pièce jointe n'est lu.
            table = com_folder.GetTable()
            cols = table.Columns
            cols.RemoveAll()
            cols.Add("MessageClass")
            cols.Add("EntryID")
            cols.Add(PR_STORE_ENTRYID)
            cols.Add(PR_SEARCH_KEY)
            cols.Add(PR_INTERNET_MESSAGE_ID)
            cols.Add(PR_MESSAGE_DELIVERY_TIME)
            cols.Add(PR_SENDER_SMTP_ADDRESS)
            cols.Add(PR_SENDER_EMAIL_ADDRESS)
            cols.Add(PR_SUBJECT)

            while not table.EndOfTable:
                rows = table.GetArray(batch_size)
                if not rows:
                    break
                for row in rows:
                    message_class = str(row[0] or "").strip().lower() if len(row) > 0 else ""
                    if not message_class.startswith("ipm.note"):
                        continue
                    entry_id = _to_hex(row[1]) if len(row) > 1 else None
                    row_store_id = _to_hex(row[2]) if len(row) > 2 else mailbox.store_id
                    search_key = _to_hex(row[3]) if len(row) > 3 else None
                    inet_id = str(row[4]).strip() if len(row) > 4 and row[4] else None
                    received_at = _format_iso_utc(row[5]) if len(row) > 5 else None
                    sender_email = None
                    if len(row) > 6 and row[6]:
                        sender_email = _extract_email_if_valid(str(row[6]))
                    if not sender_email and len(row) > 7 and row[7]:
                        sender_email = _extract_email_if_valid(str(row[7]))
                    subject = str(row[8]).strip()[:998] if len(row) > 8 and row[8] else None

                    # GetTable reste le chemin rapide. On ne relit un élément MAPI
                    # individuellement que si l'expéditeur ou l'objet manque (sans Body/PJ).
                    # Une date absente seule ne déclenche pas une lecture COM coûteuse.
                    if not sender_email or not subject:
                        fallback_sender, fallback_subject, fallback_received = self._read_item_metadata_fallback(
                            entry_id, row_store_id or mailbox.store_id
                        )
                        sender_email = sender_email or fallback_sender
                        subject = subject or fallback_subject
                        received_at = received_at or fallback_received

                    fp = compute_message_fingerprint(
                        email,
                        internet_message_id=inet_id,
                        pr_search_key=search_key,
                        entry_id=entry_id,
                        received_at=received_at,
                    )
                    results.append(
                        ObservedMessageMeta(
                            mailbox_email=email,
                            folder_path=folder.full_path,
                            entry_id=entry_id,
                            store_id=row_store_id or mailbox.store_id,
                            pr_search_key=search_key,
                            internet_message_id=inet_id,
                            received_at=received_at,
                            fingerprint=fp,
                            sender_email=sender_email,
                            subject=subject,
                        )
                    )
        except Exception as exc:
            raise OutlookUnavailableError(
                f"Erreur COM lors de la lecture du dossier '{folder.full_path}' : {exc}"
            ) from exc

        return results
