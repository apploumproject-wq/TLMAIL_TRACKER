"""Moteur de rapprochement des messages et détection fiable des déplacements.

Règles métier strictes :
- Aucun corps de message, aucune pièce jointe, aucun sujet confidentiel.
- Un message déplacé de A vers B n'est jamais compté comme nouveau message.
- Aucun déplacement intermédiaire ni auteur humain n'est inventé.
- L'analyse initiale (baseline) établit l'inventaire sans inonder `newMessages`.
"""

from __future__ import annotations

import hashlib
from datetime import datetime, timezone
from typing import Optional

from .models import DetectedFolder, ObservedMessageMeta, SyncBatchPlan


def compute_message_fingerprint(
    mailbox_email: str,
    *,
    internet_message_id: Optional[str] = None,
    pr_search_key: Optional[str] = None,
    entry_id: Optional[str] = None,
    received_at: Optional[str] = None,
) -> str:
    """Calcule une empreinte SHA-256 déterministe à partir des seuls identifiants techniques."""
    seed = "|".join(
        [
            mailbox_email.strip().lower(),
            (internet_message_id or "").strip().lower(),
            (pr_search_key or "").strip().upper(),
            (entry_id or "").strip(),
            (received_at or "").strip(),
        ]
    )
    return hashlib.sha256(seed.encode("utf-8")).hexdigest()


def _was_received_before_baseline(received_at: Optional[str], baseline_at: Optional[str]) -> bool:
    """Repère un ancien message découvert tardivement après la baseline locale.

    Outlook Cached Exchange Mode peut n'exposer d'abord qu'une partie des messages
    locaux. Les éléments plus anciens chargés ensuite ne doivent pas devenir de
    faux événements « nouveau message ». En cas de date absente/invalide, on reste
    conservateur et on ne les compte pas comme nouveaux.
    """
    if not baseline_at:
        return False
    if not received_at:
        return True
    try:
        received = datetime.fromisoformat(received_at.replace("Z", "+00:00"))
        baseline = datetime.fromisoformat(baseline_at.replace("Z", "+00:00"))
        if received.tzinfo is None:
            received = received.replace(tzinfo=timezone.utc)
        if baseline.tzinfo is None:
            baseline = baseline.replace(tzinfo=timezone.utc)
        return received <= baseline
    except (TypeError, ValueError):
        return True


def _safe_id(value: Optional[str], max_len: int = 400) -> Optional[str]:
    if not value:
        return None
    cleaned = value.strip()
    if not cleaned:
        return None
    if len(cleaned) <= max_len:
        return cleaned
    return None


def _build_api_item(msg: ObservedMessageMeta, *, folder_path: str) -> dict:
    item: dict = {
        "folderPath": folder_path[:600],
        "fingerprint": msg.fingerprint[:128],
    }
    inet_id = _safe_id(msg.internet_message_id, 400)
    if inet_id:
        item["internetMessageId"] = inet_id
    entry_id = _safe_id(msg.entry_id, 400)
    if entry_id:
        item["entryId"] = entry_id
    if msg.received_at:
        item["receivedAt"] = msg.received_at[:80]
    if msg.sender_email:
        item["senderEmail"] = msg.sender_email[:320]
    if msg.subject:
        item["subject"] = msg.subject[:998]
    return item


def _build_move_item(
    msg: ObservedMessageMeta,
    *,
    from_folder_path: str,
    to_folder_path: str,
    detected_at: str,
    previous_row: Optional[dict] = None,
) -> dict:
    # Outlook/MAPI peut ne pas retourner certaines propriétés sur un scan.
    # On conserve alors les dernières valeurs connues localement au lieu de
    # produire un événement de déplacement sans expéditeur, objet ou date reçue.
    previous = previous_row or {}
    item: dict = {
        "fromFolderPath": from_folder_path[:600],
        "toFolderPath": to_folder_path[:600],
        # L'heure métier est celle de la synchronisation qui constate le mouvement.
        "movedAt": detected_at[:80],
        "fingerprint": msg.fingerprint[:128],
    }
    inet_id = _safe_id(msg.internet_message_id or previous.get("internet_message_id"), 400)
    if inet_id:
        item["internetMessageId"] = inet_id
    entry_id = _safe_id(msg.entry_id or previous.get("entry_id"), 400)
    if entry_id:
        item["entryId"] = entry_id
    received_at = msg.received_at or previous.get("received_at")
    if received_at:
        item["receivedAt"] = str(received_at)[:80]
    sender_email = msg.sender_email or previous.get("sender_email")
    if sender_email:
        item["senderEmail"] = str(sender_email)[:320]
    subject = msg.subject or previous.get("subject")
    if subject:
        item["subject"] = str(subject)[:998]
    return item


def reconcile_mailbox_scan(
    *,
    mailbox_email: str,
    monitored_folders: list[DetectedFolder],
    previous_rows: list[dict],
    current_messages: list[ObservedMessageMeta],
    detected_at: str,
    is_initial_baseline: bool,
    baseline_at: Optional[str] = None,
    metadata_backfill: bool = False,
) -> SyncBatchPlan:
    """Compare l'observation courante aux observations locales précédentes."""
    low_email = mailbox_email.strip().lower()

    # Index de rapprochement par ordre de stabilité décroissant
    by_inet: dict[str, dict] = {}
    by_search_key: dict[str, dict] = {}
    by_entry: dict[str, dict] = {}
    by_fp: dict[str, dict] = {}

    for row in previous_rows:
        inet = (row.get("internet_message_id") or "").strip().lower()
        if inet and inet not in by_inet:
            by_inet[inet] = row
        sk = (row.get("pr_search_key") or "").strip().upper()
        if sk and sk not in by_search_key:
            by_search_key[sk] = row
        eid = (row.get("entry_id") or "").strip()
        if eid and eid not in by_entry:
            by_entry[eid] = row
        fp = (row.get("fingerprint") or "").strip().lower()
        if fp and fp not in by_fp:
            by_fp[fp] = row

    used_prev_ids: set[int] = set()
    new_messages: list[dict] = []
    moved_messages: list[dict] = []
    present_messages: list[dict] = []
    already_known_count = 0

    # Compte réel par dossier à partir des messages examinés ou du compteur Outlook
    counts_by_folder: dict[str, int] = {}
    for msg in current_messages:
        counts_by_folder[msg.folder_path] = counts_by_folder.get(msg.folder_path, 0) + 1

    def find_match(msg: ObservedMessageMeta) -> Optional[dict]:
        candidates = [
            by_inet.get((msg.internet_message_id or "").strip().lower()) if msg.internet_message_id else None,
            by_search_key.get((msg.pr_search_key or "").strip().upper()) if msg.pr_search_key else None,
            by_entry.get((msg.entry_id or "").strip()) if msg.entry_id else None,
            by_fp.get(msg.fingerprint.strip().lower()),
        ]
        for candidate in candidates:
            if candidate is None:
                continue
            row_id = int(candidate["id"])
            if row_id not in used_prev_ids:
                used_prev_ids.add(row_id)
                return candidate
        return None

    for msg in current_messages:
        match = find_match(msg)
        if match is None:
            if is_initial_baseline or _was_received_before_baseline(msg.received_at, baseline_at):
                # Message déjà présent sur Exchange avant notre première observation,
                # mais téléchargé/visible localement seulement après (cache Outlook).
                present_messages.append(_build_api_item(msg, folder_path=msg.folder_path))
            else:
                new_messages.append(_build_api_item(msg, folder_path=msg.folder_path))
            continue

        # Le message avait disparu d'un scan complet précédent. Son ancien dossier
        # n'est plus une source fiable : il a pu traverser des dossiers non surveillés.
        # On actualise sa présence sans inventer un déplacement direct.
        if not bool(match.get("is_present_last_scan", 1)):
            present_messages.append(_build_api_item(msg, folder_path=msg.folder_path))
            already_known_count += 1
            continue

        prev_folder = (match.get("current_folder_path") or "").strip()
        if prev_folder and prev_folder.lower() != msg.folder_path.strip().lower():
            # Déplacement confirmé : NE PAS ajouter dans new_messages
            moved_messages.append(
                _build_move_item(
                    msg,
                    from_folder_path=prev_folder,
                    to_folder_path=msg.folder_path,
                    detected_at=detected_at,
                    previous_row=match,
                )
            )
            already_known_count += 1
        else:
            # Une seule passe de rattrapage après mise à jour de l'agent :
            # renvoie les métadonnées des messages déjà connus au serveur,
            # sans créer de nouvel événement ni de déplacement.
            if metadata_backfill and (msg.received_at or msg.sender_email or msg.subject):
                present_messages.append(_build_api_item(msg, folder_path=msg.folder_path))
            already_known_count += 1

    # Une disparition d'un message précédemment observé n'est pas un déplacement.
    # On la transmet comme perte d'observation uniquement après un scan complet.
    missing_messages: list[dict] = []
    if not is_initial_baseline:
        for row in previous_rows:
            row_id = int(row.get("id") or 0)
            if row_id in used_prev_ids or not bool(row.get("is_present_last_scan", 1)):
                continue
            missing: dict = {}
            inet_id = _safe_id(row.get("internet_message_id"), 400)
            entry_id = _safe_id(row.get("entry_id"), 400)
            fingerprint = _safe_id(row.get("fingerprint"), 128)
            if inet_id:
                missing["internetMessageId"] = inet_id
            if entry_id:
                missing["entryId"] = entry_id
            if fingerprint:
                missing["fingerprint"] = fingerprint
            if row.get("received_at"):
                missing["receivedAt"] = str(row["received_at"])[:80]
            if missing:
                missing_messages.append(missing)

    monitored_folder_payload = [
        {
            "fullPath": f.full_path[:600],
            "externalFolderId": f.external_folder_id[:300],
            "name": f.name[:200],
            "messageCount": max(0, int(counts_by_folder.get(f.full_path, f.current_message_count))),
        }
        for f in monitored_folders
    ]

    missing_count = max(0, len(previous_rows) - len(used_prev_ids))

    return SyncBatchPlan(
        mailbox_email=low_email,
        folders=monitored_folder_payload,
        new_messages=new_messages,
        moved_messages=moved_messages,
        present_messages=present_messages,
        missing_messages=missing_messages,
        updated_observations=current_messages,
        examined_count=len(current_messages),
        already_known_count=already_known_count,
        missing_from_monitored_count=missing_count,
        is_initial_baseline=is_initial_baseline,
    )
