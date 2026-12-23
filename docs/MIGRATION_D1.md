# Déploiement Cloudflare Workers + D1

## Architecture actuelle

- `server/app.ts` contient les routes Express communes.
- `server.ts` démarre la version locale avec SQLite.
- `worker.ts` démarre la même application dans Cloudflare Workers avec `D1Adapter`.
- `wrangler.toml` configure le Worker, le binding D1 et les fichiers statiques `dist/`.
- Les routes `/api/*` passent par le Worker ; les autres ressources sont servies par Cloudflare Static Assets.
- Le Worker utilise le runtime Node.js compatible Cloudflare. Un alias Wrangler remplace `iconv-lite` par un stub : les requêtes JSON sont lues par le parseur natif de TLMail, pas par Express body-parser.

## Création et initialisation de D1

1. Se connecter au compte Cloudflare dédié à TLMail Tracking.
2. Créer la base :
   ```bash
   npm run cf:db:create
   ```
3. Copier le `database_id` retourné dans `wrangler.toml`, (la configuration du dépôt contient déjà l'identifiant D1 du compte dédié).
4. Appliquer le schéma distant :
   ```bash
   npm run cf:db:migrate:remote
   ```

Les migrations sont dans `server/db/migrations/`. Wrangler conserve leur historique dans sa table de migrations D1.

## Comptes administrateurs

Le premier compte administrateur est créé une seule fois avec `INITIAL_ADMIN_SETUP_KEY`. Ensuite, les administrateurs peuvent ajouter ou supprimer d'autres comptes depuis **Paramètres → Comptes administrateurs**. Le dernier administrateur ne peut pas être supprimé.

## Secrets obligatoires

Définir les deux secrets dans le Worker, depuis le même compte Cloudflare :

```bash
npx wrangler secret put INITIAL_ADMIN_SETUP_KEY
npx wrangler secret put AGENT_ENROLLMENT_KEY
```

- `INITIAL_ADMIN_SETUP_KEY` protège la création du premier administrateur. La clé doit être saisie une seule fois dans le formulaire d'initialisation.
- `AGENT_ENROLLMENT_KEY` protège l'enregistrement des nouveaux agents Windows.

Ne jamais placer ces valeurs dans Git, dans `wrangler.toml` ou dans le frontend.

## Compilation et déploiement

```bash
npm run build
npm run cf:deploy
```

Le Worker est accessible via son URL `workers.dev`. Cette URL devra être renseignée dans la configuration de chaque agent Windows.

## Tests automatiques

Le workflow `.github/workflows/validate-cloudflare-worker.yml` :
1. vérifie TypeScript et compile le frontend ;
2. construit le bundle Worker sans le déployer ;
3. applique les migrations sur une base D1 locale ;
4. démarre le Worker localement ;
5. teste l'initialisation administrateur et la connexion ;
6. teste l'entreprise, la boîte mail, l'enrôlement agent, la découverte des dossiers, la création d'un événement, la répétition idempotente d'une synchronisation et le déplacement d'un message.

Exécution manuelle possible depuis GitHub Actions.

## Limite transactionnelle D1

D1 ne fournit pas de transaction interactive `BEGIN/COMMIT`. Les écritures devant être atomiques utilisent `D1Database.batch()` (notamment la création initiale de l'administrateur et la sélection groupée des dossiers). Les traitements de synchronisation comportent plusieurs lectures et écritures successives ; ils doivent donc rester idempotents et être validés par les tests de reprise avant un usage de production. Ne pas considérer un test de compilation seul comme une validation de production.
