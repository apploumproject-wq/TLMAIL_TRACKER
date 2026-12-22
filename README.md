# TLMail Tracking

Application web professionnelle de suivi des flux de courriers électroniques **Outlook Classic** par entreprise cliente, boîte mail et dossier.

## Fonctionnalités principales

- **Gestion des entreprises** : création, modification, désactivation et suivi des adresses rattachées (une adresse = une seule entreprise).
- **Gestion des boîtes mail** : enregistrement manuel sans OAuth Microsoft, suivi de détection Outlook, état de surveillance et alerte de données anciennes.
- **Configuration des dossiers** : arborescence complète remontée par l'agent Windows, activation/désactivation indépendante de chaque dossier et sous-dossier. Exclusion automatique par défaut des dossiers techniques et des archives en ligne.
- **Suivi fiable des messages et déplacements** : conservation stricte des métadonnées techniques (`internet_message_id`, `entry_id`, empreinte), **sans lecture du corps ni téléchargement des pièces jointes**. Rapprochement conservateur : aucun déplacement n'est inventé si les identifiants ne le confirment pas.
- **API REST pour agents Windows** : enregistrement, récupération de configuration, découverte de dossiers, synchronisation idempotente et contrôle de statut.
- **Tableau de bord & Historique** : filtres croisés, graphiques lisibles, distinction stricte entre instantané actuel et événements historiques, export CSV compatible Excel (UTF-8 avec BOM).
- **Séparation réel / démonstration** : toutes les tables métier portent `data_origin` (`real` ou `demo`). Aucune donnée simulée n'apparaît dans l'espace réel.

## Structure du projet

```
.
├── server.ts                         # Serveur Express + API REST + montage Vite / statique
├── server/
│   ├── security.ts                   # Hachage scrypt, jetons aléatoires, protection CSV
│   └── db/
│       ├── adapter.ts                # Interface DatabaseAdapter indépendante du moteur SQL
│       ├── sqlite-adapter.ts         # Adaptateur SQLite local (node:sqlite)
│       ├── d1-adapter.example.ts     # Adaptateur de référence Cloudflare D1
│       ├── migrator.ts               # Exécuteur idempotent des migrations SQL
│       ├── migrations/
│       │   └── 0001_initial.sql      # Schéma SQLite / D1
│       ├── folder-classifier.ts      # Détection dossiers techniques et archives en ligne
│       ├── repository.ts             # Couche métier 100 % requêtes paramétrées
│       └── demo-seed.ts              # Jeu de démonstration isolé (AVR PLOMBERIE & BatiNord)
├── src/
│   ├── types.ts                      # Types TypeScript partagés
│   ├── lib/
│   │   ├── api.ts                    # Client REST (jeton Bearer en mémoire)
│   │   └── format.ts                 # Formatage dates, nombres et libellés français
│   ├── components/
│   │   ├── AuthGate.tsx              # Initialisation administrateur & connexion
│   │   └── AppShell.tsx              # Navigation latérale & commutateur Réel / Démo
│   └── views/                        # Les 7 sections fonctionnelles
│       ├── DashboardView.tsx
│       ├── CompaniesView.tsx
│       ├── MailboxesView.tsx
│       ├── FoldersView.tsx
│       ├── HistoryView.tsx
│       ├── AgentsView.tsx
│       └── SettingsView.tsx
└── docs/
    ├── API_AGENT.md                  # Spécification REST pour l'agent Windows
    └── MIGRATION_D1.md               # Guide de migration Cloudflare Pages / Workers / D1
```

## Installation locale

Prérequis : **Node.js 22+** (utilise `node:sqlite` nativement, aucune compilation native requise).

```bash
npm install
cp .env.example .env
npm run dev
```

L'application est accessible sur `http://localhost:3000`.

### Premier démarrage

Lors de la première ouverture, aucun compte administrateur n'existe encore : un écran d'initialisation sécurisée permet de créer le premier compte (mot de passe haché avec `scrypt`). Une fois créé, cette route se verrouille automatiquement.

### Production

```bash
npm run build
NODE_ENV=production npm start
```

## Variables d'environnement

Voir `.env.example` :
- `PORT` : port HTTP (défaut `3000`).
- `DB_PATH` : chemin relatif du fichier SQLite (`./data/tlmail-tracking.sqlite`).
- `AGENT_ENROLLMENT_KEY` : clé optionnelle exigée dans l'en-tête `x-enrollment-key` lors de `POST /api/agent/register`.
- `AGENT_STALE_MINUTES` : délai avant qu'un agent ne soit signalé inactif (défaut `60`).
- `DATA_STALE_MINUTES` : délai avant qu'une boîte ne soit signalée avec données anciennes (défaut `120`).
