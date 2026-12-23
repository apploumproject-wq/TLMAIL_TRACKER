# TLMail Tracking

Application web professionnelle de suivi des flux de courriers électroniques **Outlook Classic** par entreprise cliente, boîte mail et dossier.

## Fonctionnalités principales

- **Gestion des entreprises** : création, modification, désactivation et suivi des adresses rattachées (une adresse = une seule entreprise).
- **Gestion des boîtes mail** : enregistrement manuel sans OAuth Microsoft, suivi de détection Outlook, état de surveillance et alerte de données anciennes.
- **Configuration des dossiers** : arborescence complète remontée par l'agent Windows, activation/désactivation indépendante de chaque dossier et sous-dossier. Exclusion automatique par défaut des dossiers techniques et des archives en ligne.
- **Suivi fiable des messages et déplacements** : conservation stricte des métadonnées techniques (`internet_message_id`, `entry_id`, empreinte), **sans lecture du corps ni téléchargement des pièces jointes**. Rapprochement conservateur : aucun déplacement n'est inventé si les identifiants ne le confirment pas.
- **API REST pour agents Windows** : enregistrement, récupération de configuration, découverte de dossiers, synchronisation idempotente et contrôle de statut.
- **Tableau de bord & Historique** : filtres croisés, graphiques lisibles, distinction stricte entre instantané actuel et événements historiques, export CSV compatible Excel (UTF-8 avec BOM).
- **Comptes administrateurs** : création du premier compte au démarrage, puis ajout et suppression d'autres administrateurs depuis Paramètres (le dernier compte ne peut pas être supprimé).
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

## Installation locale sur Windows (serveur initial)

La première phase de déploiement utilise **ton PC comme serveur central** :
- le tableau de bord et l'API tournent sur ton PC ;
- la base centrale est un fichier SQLite situé dans `data/tlmail-tracking.sqlite` ;
- les agents Windows des autres postes enverront leurs synchronisations vers l'adresse réseau de ce PC ;
- le PC doit rester allumé et le serveur démarré pour recevoir les synchronisations.

### Préparation (une seule fois)

Prérequis : **Node.js 22 ou plus** et une connexion Internet pendant l'installation des dépendances. Aucun droit administrateur Windows n'est normalement requis si Node.js est déjà installé pour ton compte.

1. Télécharger ou extraire le dépôt sur le PC qui hébergera TLMail Tracking.
2. Ouvrir le dossier du projet.
3. Double-cliquer sur `scripts/setup-local.bat`.
4. Attendre la fin des contrôles TypeScript et de la compilation.

Le script crée `.env` depuis `.env.example`, prépare le dossier `data`, installe les dépendances et compile l'interface. Il ne supprime pas une base existante.

### Démarrer le serveur

Double-cliquer sur `scripts/start-local.bat`. Laisser la fenêtre ouverte pendant l'utilisation, puis ouvrir **http://localhost:3000** sur ce PC. Au premier accès, créer le compte administrateur.

Pour arrêter le serveur, utiliser `Ctrl+C` dans sa fenêtre.

### Sauvegarde

Arrêter le serveur avant de copier le fichier `data/tlmail-tracking.sqlite`. Sauvegarder également le fichier `.env` dans un emplacement privé : il peut contenir des paramètres secrets. Ne jamais publier ces deux fichiers dans GitHub.

### Accès des autres postes

Le serveur écoute sur les interfaces réseau du PC. Pour connecter un agent depuis un autre poste, il faudra utiliser l'adresse IP locale du PC (par exemple `http://192.168.x.x:3000`) et autoriser le port 3000 sur le réseau privé Windows si le pare-feu le demande. **Ne pas exposer directement ce serveur sur Internet** : l'accès distant sécurisé sera traité dans une étape dédiée.

### Vérification

L'API doit répondre à `http://localhost:3000/api/health` avec `status: ok` et `database: sqlite`. La base SQLite est créée automatiquement au premier démarrage.

## Installation locale (méthode manuelle)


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


## Déploiement Cloudflare (Workers + D1)

### Déploiement automatisé depuis GitHub

Après avoir créé D1 et remplacé son identifiant dans `wrangler.toml` :

1. Créer un API Token dans le **nouveau compte Cloudflare** avec les droits Account **Workers Scripts: Edit**, **D1: Edit** et **Account Settings: Read**.
2. Dans GitHub, ouvrir **Settings → Secrets and variables → Actions** et ajouter :
   - `CLOUDFLARE_API_TOKEN` (l'Account ID est déjà renseigné dans `wrangler.toml`)
3. Dans Cloudflare, configurer aussi les secrets Worker `INITIAL_ADMIN_SETUP_KEY` et `AGENT_ENROLLMENT_KEY`.
4. Dans GitHub, ouvrir **Actions → Deploy TLMail Tracking to Cloudflare → Run workflow**.

Le workflow applique les migrations distantes, compile l'interface et déploie le Worker. Il est manuel : aucun déploiement Cloudflare automatique n'est lancé à chaque commit. Le compte Cloudflare dédié et l'identifiant D1 sont déjà configurés dans `wrangler.toml`.


La version Cloudflare utilise le même frontend React et les mêmes routes Express que la version locale, mais remplace SQLite par Cloudflare D1. Le Worker sert les routes API et Cloudflare Static Assets sert les fichiers du dossier `dist/`.

### Préparation du compte Cloudflare dédié

1. Connecter le dépôt GitHub au **compte Cloudflare dédié à TLMail Tracking**.
2. Créer la base D1 `tlmail-tracking` (ou exécuter `npm run cf:db:create`).
3. Copier le `database_id` retourné par Cloudflare dans `wrangler.toml`, (la configuration du dépôt contient déjà l'identifiant D1 du compte dédié).
4. Appliquer les migrations avec `npm run cf:db:migrate:remote` (déjà exécuté automatiquement par le workflow de déploiement).
5. Définir le secret Worker `AGENT_ENROLLMENT_KEY` dans les paramètres du Worker. L'enrôlement des agents reste désactivé tant que ce secret n'est pas présent.
6. Déployer avec `npm run cf:deploy`.

Commandes utiles : `npm run cf:db:create`, `npm run cf:db:migrate:local`, `npm run cf:db:migrate:remote`, `npm run cf:deploy`.

**Important :** ne déployer aucune ressource dans l'ancien compte Cloudflare. Le Worker public ne doit pas être utilisé en production tant que la procédure de création du premier compte administrateur et sa protection ne sont pas validées. D1 n'offre pas de transaction interactive `BEGIN/COMMIT` ; les opérations multi-étapes doivent donc rester idempotentes ou être regroupées en `batch()` lorsqu'elles doivent être atomiques.
