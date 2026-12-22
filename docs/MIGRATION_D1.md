# Migration vers Cloudflare Pages, Workers et D1

TLMail Tracking est structuré autour d'une couche d'accès aux données indépendante du fournisseur SQL (`DatabaseAdapter` dans `server/db/adapter.ts`).

## Étapes de migration

1. **Créer la base Cloudflare D1**
   ```bash
   wrangler d1 create tlmail-tracking
   ```

2. **Appliquer le schéma SQL existant**
   Le fichier `server/db/migrations/0001_initial.sql` utilise exclusivement de la syntaxe SQLite/D1 standard.
   ```bash
   wrangler d1 execute tlmail-tracking --file=./server/db/migrations/0001_initial.sql
   ```

3. **Brancher `D1Adapter`**
   Renommer `server/db/d1-adapter.example.ts` en `server/db/d1-adapter.ts` et instancier :
   ```ts
   const adapter = new D1Adapter(env.DB);
   const repo = new TrackingRepository(adapter, 'cloudflare-d1');
   ```

4. **Adapter le point d'entrée HTTP**
   Déplacer les routes `/api/*` de `server.ts` vers un Worker Cloudflare (ou Pages Functions `functions/api/[[route]].ts` avec Hono ou le routeur natif `Request`/`Response`) en appelant directement les méthodes de `TrackingRepository`.

5. **Déployer le frontend React**
   Exécuter `npm run build` puis déployer le dossier `dist/` sur **Cloudflare Pages**.

6. **Variables d'environnement / Secrets Cloudflare**
   Configurer via `wrangler secret put` :
   - `AGENT_ENROLLMENT_KEY` (optionnel, recommandé en production)
   - `AGENT_STALE_MINUTES`
   - `DATA_STALE_MINUTES`
