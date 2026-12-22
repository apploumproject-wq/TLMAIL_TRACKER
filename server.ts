import 'dotenv/config';
import { SqliteAdapter } from './server/db/sqlite-adapter.ts';
import { runMigrations } from './server/db/migrator.ts';
import { createApp } from './server/app.ts';

const PORT = Number(process.env.PORT || 3000);
const DB_PATH = process.env.DB_PATH || './data/tlmail-tracking.sqlite';

const sqlite = new SqliteAdapter(DB_PATH);
await runMigrations(sqlite);
const app = await createApp(sqlite, { serveFrontend: true, databasePath: sqlite.dbPath });

app.listen(PORT, '0.0.0.0', () => {
  console.log(`TLMail Tracking prêt sur http://0.0.0.0:${PORT} (SQLite: ${sqlite.dbPath})`);
});
