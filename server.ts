import 'dotenv/config';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { SqliteAdapter } from './server/db/sqlite-adapter.ts';
import { runMigrations } from './server/db/migrator.ts';
import { createApp } from './server/app.ts';

const PORT = Number(process.env.PORT || 3000);
const DB_PATH = process.env.DB_PATH || './data/tlmail-tracking.sqlite';

const sqlite = new SqliteAdapter(DB_PATH);
await runMigrations(sqlite);
const app = await createApp(sqlite, { databasePath: sqlite.dbPath });

if (process.env.NODE_ENV !== 'production') {
  const { createServer: createViteServer } = await import('vite');
  const vite = await createViteServer({ server: { middlewareMode: true }, appType: 'spa' });
  app.use(vite.middlewares);
} else {
  const distPath = path.resolve(process.cwd(), 'dist');
  if (fs.existsSync(distPath)) {
    app.use(express.static(distPath));
    app.get('*', (_req, res) => res.sendFile(path.join(distPath, 'index.html')));
  }
}

app.listen(PORT, '0.0.0.0', () => {
  console.log(`TLMail Tracking prêt sur http://0.0.0.0:${PORT} (SQLite: ${sqlite.dbPath})`);
});
