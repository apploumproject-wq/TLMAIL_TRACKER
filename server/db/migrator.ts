import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseAdapter } from './adapter.ts';

export async function runMigrations(db: DatabaseAdapter): Promise<string[]> {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
  `);

  const migrationsDir = path.resolve(process.cwd(), 'server', 'db', 'migrations');
  if (!fs.existsSync(migrationsDir)) {
    return [];
  }

  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort();

  const appliedRows = await db.all<{ version: string }>('SELECT version FROM schema_migrations');
  const appliedSet = new Set(appliedRows.map((r) => r.version));
  const newlyApplied: string[] = [];

  for (const file of files) {
    if (appliedSet.has(file)) {
      continue;
    }
    const fullPath = path.join(migrationsDir, file);
    const sql = fs.readFileSync(fullPath, 'utf8');
    await db.transaction(async () => {
      await db.exec(sql);
      await db.run(
        'INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)',
        [file, new Date().toISOString()],
      );
    });
    newlyApplied.push(file);
  }

  return newlyApplied;
}
