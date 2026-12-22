# Documentation API — Agent Windows Outlook Classic

Tous les endpoints protégés nécessitent **HTTPS en production** et les en-têtes suivants :

```http
Authorization: Bearer <agent_token>
X-Installation-Id: <installation_id>
Content-Type: application/json
```

Le jeton d'agent est généré une seule fois et stocké sous forme d'empreinte SHA-256 côté serveur.

---

## 1. `POST /api/agent/register`

Enregistre une installation Windows (ou renouvelle son jeton).
Si `AGENT_ENROLLMENT_KEY` est défini côté serveur, ajouter l'en-tête `x-enrollment-key`.

**Corps de requête**
```json
{
  "installationId": "pc-avr-01-guid",
  "hostname": "PC-ACCUEIL-AVR",
  "displayName": "Poste Accueil AVR",
  "windowsUser": "s.martin",
  "outlookVersion": "Outlook Classic 365",
  "agentVersion": "1.0.0"
}
```

**Réponse (`201 Created`)**
```json
{
  "installationId": "pc-avr-01-guid",
  "token": "tlm_ag_...",
  "agent": { "id": "ag_...", "computedStatus": "online" },
  "notice": "Conservez ce jeton de manière sécurisée sur le poste Windows : il ne sera plus affiché."
}
```

---

## 2. `GET /api/agent/config`

Retourne les adresses e-mail connues du serveur, les dossiers explicitement surveillés et les dossiers exclus.

**Réponse (`200 OK`)**
```json
{
  "serverTime": "2026-12-22T14:00:00.000Z",
  "mailboxes": [
    {
      "email": "avrplomberie@avrplomberie.fr",
      "companyName": "AVR PLOMBERIE",
      "monitoringEnabled": true,
      "monitoredFolders": [
        "Boîte de réception",
        "Boîte de réception/01 - Demandes à saisir"
      ],
      "excludedFolders": [
        "Problèmes de synchronisation",
        "Archive en ligne"
      ]
    }
  ]
}
```

---

## 3. `POST /api/agent/discovery`

Transmet les boîtes Outlook détectées et leur arborescence complète. Les dossiers techniques (`Problèmes de synchronisation`, `Courrier indésirable`, `Boîte d'envoi`, etc.) et archives en ligne sont automatiquement marqués non surveillés par défaut.

**Corps de requête**
```json
{
  "mailboxes": [
    {
      "email": "avrplomberie@avrplomberie.fr",
      "folders": [
        { "externalFolderId": "id-1", "fullPath": "Boîte de réception", "currentMessageCount": 24 },
        { "externalFolderId": "id-2", "fullPath": "Boîte de réception/01 - Demandes à saisir", "currentMessageCount": 18 },
        { "externalFolderId": "id-3", "fullPath": "Archive en ligne", "currentMessageCount": 460 }
      ]
    }
  ]
}
```

---

## 4. `POST /api/agent/sync`

Synchronisation périodique **idempotente** (grâce à `idempotencyKey`). En cas de coupure réseau, l'agent peut renvoyer exactement le même payload sans créer de doublon.

> **Confidentialité** : ne jamais envoyer le corps des e-mails ni les pièces jointes.

**Corps de requête**
```json
{
  "idempotencyKey": "sync-20261222T140500Z-avr",
  "mailboxEmail": "avrplomberie@avrplomberie.fr",
  "syncedAt": "2026-12-22T14:05:00.000Z",
  "folders": [
    { "fullPath": "Boîte de réception", "messageCount": 25 },
    { "fullPath": "Boîte de réception/01 - Demandes à saisir", "messageCount": 19 }
  ],
  "newMessages": [
    {
      "internetMessageId": "<abc123@fournisseur.fr>",
      "entryId": "00000000ENTRY1",
      "fingerprint": "sha256_optionnel",
      "folderPath": "Boîte de réception",
      "receivedAt": "2026-12-22T14:02:10.000Z"
    }
  ],
  "movedMessages": [
    {
      "internetMessageId": "<abc123@fournisseur.fr>",
      "entryId": "00000000ENTRY2",
      "fromFolderPath": "Boîte de réception",
      "toFolderPath": "Boîte de réception/01 - Demandes à saisir",
      "movedAt": "2026-12-22T14:04:00.000Z"
    }
  ]
}
```

Si `mailboxEmail` n'est associée à aucune entreprise sur le site, le serveur répond `202 Accepted` avec `"matched": false`.

---

## 5. `GET /api/agent/status`

Heartbeat et vérification du jeton. Actualise `last_seen_at` côté serveur et renvoie l'état courant ainsi que le seuil `agentStaleMinutes`.
