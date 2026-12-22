# TLMT Windows Agent

Agent Windows léger et autonome destiné à **Outlook Classic**, chargé de collecter uniquement les métadonnées techniques des boîtes mail, dossiers et déplacements de messages pour l'application web **TLMail Tracking**.

## Prérequis et compatibilité

- **Système** : Windows 10 ou Windows 11 (64 bits).
- **Messagerie** : **Outlook Classic** installé, configuré avec un profil accessible.
- **Non compatible avec le « nouvel Outlook »** : cet agent repose sur l'interface COM MAPI d'Outlook Classic (`pywin32`). Le nouvel Outlook ne prend pas en charge COM et n'est **pas** annoncé comme compatible.
- **Aucune dépendance Python** sur le poste final une fois installé via `TLMT-Agent.exe` ou l'installateur `TLMT-Agent-Setup-1.0.0.exe`.
- **Aucune connexion Microsoft supplémentaire / aucun OAuth Microsoft**.

## Garanties de confidentialité et de sécurité

- **Aucun contenu lu ni transmis** : l'agent utilise `Folder.GetTable()` avec des propriétés MAPI techniques uniquement (`EntryID`, `PR_STORE_ENTRYID`, `PR_SEARCH_KEY`, `PR_INTERNET_MESSAGE_ID`, `PR_MESSAGE_DELIVERY_TIME`). Il ne lit jamais `Body`, `HTMLBody`, `RTFBody`, ni les pièces jointes.
- **Double garde-fou** : le client API refuse l'envoi de tout champ interdit (`body`, `htmlBody`, `textBody`, `bodyPreview`, `attachments`, `rawMime`, `eml`), et le serveur TLMail Tracking les rejette également (`HTTP 400`).
- **Lecture seule stricte** : l'agent ne modifie, ne crée et ne déplace aucun message ni dossier dans Outlook.
- **Protection des secrets Windows DPAPI** : le jeton d'agent et l'éventuelle clé d'enrôlement sont chiffrés via `CryptProtectData` (`crypt32.dll`) pour le compte Windows courant. Ils ne sont jamais écrits en clair dans `config.json` ni dans les journaux.
- **HTTPS obligatoire** en production (HTTP toléré uniquement sur `127.0.0.1` / `localhost` avec `allow_insecure_localhost: true` pour les tests).
- **File d'attente locale SQLite durable** : en cas de coupure réseau, les lots sont conservés dans `%LOCALAPPDATA%\TLMT-Agent\tlmt_agent_state.sqlite` et ne sont supprimés qu'après confirmation HTTP `200`/`202` du serveur.

## Architecture du projet

```text
tlmt-agent/
├── main.py                      # Point d'entrée (GUI, --once, --headless, --diagnose)
├── config.example.json          # Modèle de configuration sans secret
├── requirements.txt             # pywin32 & pyinstaller (Windows)
├── TLMT-Agent.spec              # Spécification PyInstaller -> TLMT-Agent.exe
├── build_windows.bat            # Compilation Windows en 1 clic
├── installer/
│   └── TLMT-Agent.iss           # Script d'installateur Inno Setup
├── tlmt_agent/
│   ├── __init__.py              # Version et métadonnées
│   ├── models.py                # Structures de métadonnées strictes
│   ├── config.py                # Config JSON, validation HTTPS, exclusions par défaut
│   ├── security.py              # Chiffrement/déchiffrement Windows DPAPI
│   ├── logging_setup.py         # Journaux rotatifs + masquage des jetons
│   ├── local_db.py              # Base SQLite locale + file d'attente hors-ligne
│   ├── outlook_reader.py        # Lecteur COM Outlook Classic (mono-thread STA)
│   ├── reconciliation.py        # Rapprochement & détection fiable des déplacements
│   ├── api_client.py            # Client REST HTTPS JSON (docs/API_AGENT.md)
│   ├── sync_engine.py           # Cycle complet + reprise après coupure (30 min)
│   └── gui.py                   # Interface Windows en français (Tkinter)
└── tests/
    ├── fake_outlook.py          # Simulateur Outlook pour tests automatisés
    ├── test_agent_unit.py       # 10 scénarios obligatoires + sécurité
    └── test_agent_server_e2e.py # Intégration réelle Python -> TLMail Tracking
```

## Endpoints utilisés (conformes à `docs/API_AGENT.md`)

- `POST /api/agent/register`
- `GET /api/agent/config`
- `POST /api/agent/discovery`
- `POST /api/agent/sync`
- `GET /api/agent/status`

## Compiler `TLMT-Agent.exe` sur Windows

> **Note importante** : la génération du binaire Windows `.exe` via PyInstaller, l'installateur Inno Setup et la validation en direct contre Outlook Classic COM / Windows DPAPI doivent être exécutés sur un **poste Windows** (ils ne peuvent pas être compilés ni exécutés nativement dans un conteneur Linux).

1. Sur un poste Windows disposant de Python 3.11+ :
   ```bat
   cd tlmt-agent
   build_windows.bat
   ```
2. Le script installe `pywin32` et `pyinstaller`, exécute les tests unitaires, puis génère :
   ```text
   dist\TLMT-Agent.exe
   ```
3. Pour produire l'installateur Windows (`TLMT-Agent-Setup-1.0.0.exe`), installez [Inno Setup](https://jrsoftware.org/isinfo.php), ouvrez `installer\TLMT-Agent.iss` et cliquez sur **Compile**.

## Utilisation

Double-cliquez sur `TLMT-Agent.exe` (ou le raccourci **TLMT Windows Agent**) :
1. Cliquez sur **Paramètres** pour renseigner l'URL HTTPS de **TLMail Tracking**, le nom du poste et (si configurée sur le serveur) la clé d'enrôlement.
2. Cliquez sur **Tester la connexion**.
3. Cliquez sur **Détecter les boîtes** puis **Découvrir les dossiers**.
4. Depuis l'interface web **TLMail Tracking**, sélectionnez les dossiers à surveiller.
5. Cliquez sur **Synchroniser maintenant** : l'agent effectuera ensuite une synchronisation automatique toutes les **30 minutes**.

Options en ligne de commande (facultatives, ex. diagnostic ou tâche planifiée) :
- `TLMT-Agent.exe --diagnose` : vérifie SQLite, le serveur et la version Outlook Classic.
- `TLMT-Agent.exe --once` : exécute un cycle complet puis quitte.
- `TLMT-Agent.exe --headless` : exécute la boucle automatique sans interface graphique.

## Lancer les tests automatisés

```bash
cd tlmt-agent
python3 -m unittest discover -s tests -p "test_agent_unit.py" -v
python3 -m unittest discover -s tests -p "test_agent_server_e2e.py" -v
```

Le premier lance les tests unitaires des 10 scénarios obligatoires et des garde-fous de sécurité via un simulateur Outlook ; le second démarre une instance isolée du vrai serveur **TLMail Tracking** (SQLite temporaire) et vérifie le cycle complet Python ↔ REST ↔ base de données ↔ tableau de bord.

## Données locales et journaux

- Configuration : `%LOCALAPPDATA%\TLMT-Agent\config.json`
- Base locale : `%LOCALAPPDATA%\TLMT-Agent\tlmt_agent_state.sqlite`
- Journaux rotatifs : `%LOCALAPPDATA%\TLMT-Agent\logs\tlmt-agent.log` (bouton **Ouvrir les journaux**)

## Dépannage rapide

- **« Outlook Classic indisponible »** : vérifiez qu'Outlook Classic est bien installé (pas le nouvel Outlook), ouvert sur le bon profil Windows et exécuté avec le même niveau de privilèges que l'agent (ne pas lancer l'agent en « Administrateur » si Outlook est lancé normalement).
- **« Clé d'enrôlement invalide »** : renseignez dans **Paramètres** la même valeur que `AGENT_ENROLLMENT_KEY` sur le serveur TLMail Tracking.
- **Événements en attente > 0** : aucune donnée n'est perdue ; l'agent renverra automatiquement la file dès le retour de la connexion HTTPS.
