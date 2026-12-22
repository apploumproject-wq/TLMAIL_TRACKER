import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { DatabaseAdapter, RunResult, SqlParam } from './adapter.ts';

function resolveSafeDbPath(rawPath: string): string {
  const baseDir = path.resolve(process.cwd(), 'data');
  const requested = path.resolve(process.cwd(), rawPath);

  if (requested !== baseDir && !requested.startsWith(baseDir + path.sep)) {
    const safeFileName = path.basename(rawPath) || 'tlmail-tracking.sqlite';
    return path.join(baseDir, safeFileName);
  }
  return requested;
}

export class SqliteAdapter implements DatabaseAdapter {
  readonly driver = 'sqlite' as const;
  readonly dbPath: string;
  private db: DatabaseSync;
  private txDepth = 0;

  constructor(rawDbPath = './data/tlmail-tracking.sqlite') {
    this.dbPath = resolveSafeDbPath(rawDbPath);
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });

    this.db = new DatabaseSync(this.dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
  }

  async all<T = Record<string, unknown>>(sql: string, params: readonly SqlParam[] = []): Promise<T[]> {
    const stmt = this.db.prepare(sql);
    const rows = stmt.all(...params) as T[];
    return rows.map((row) => ({ ...row }));
  }

  async get<T = Record<string, unknown>>(sql: string, params: readonly SqlParam[] = []): Promise<T | null> {
    const stmt = this.db.prepare(sql);
    const row = stmt.get(...params) as T | undefined;
    return row ? ({ ...row } as T) : null;
  }

  async run(sql: string, params: readonly SqlParam[] = []): Promise<RunResult> {
    const stmt = this.db.prepare(sql);
    const result = stmt.run(...params);
    return {
      changes: Number(result.changes),
      lastInsertRowid: result.lastInsertRowid,
    };
  }

  async exec(sql: string): Promise<void> {
    this.db.exec(sql);
  }

  async transaction<T>(fn: () => Promise<T>): Promise<T> {
    if (this.txDepth > 0) {
      return fn();
    }
    this.txDepth += 1;
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const value = await fn();
      this.db.exec('COMMIT;');
      return value;
    } catch (error) {
      this.db.exec('ROLLBACK;');
      throw error;
    } finally {
      this.txDepth -= 1;
    }
  }

  async close(): Promise<void> {
    this.db.close();
  }
}
