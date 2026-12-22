import type { DatabaseAdapter, RunResult, SqlParam } from './adapter.ts';

/**
 * Exemple d'adaptateur Cloudflare D1.
 * Lors de la migration vers Cloudflare Workers + D1 :
 * 1. Instanciez D1Adapter(env.DB) au lieu de SqliteAdapter.
 * 2. Appliquez les migrations dans server/db/migrations/*.sql via `wrangler d1 migrations apply`.
 * 3. L'ensemble de server/db/repository.ts fonctionne sans modification majeure.
 */
export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  run(): Promise<{ meta?: { changes?: number; last_row_id?: number } }>;
}

export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike;
  exec(query: string): Promise<unknown>;
}

export class D1Adapter implements DatabaseAdapter {
  readonly driver = 'd1' as const;
  private db: D1DatabaseLike;

  constructor(db: D1DatabaseLike) {
    this.db = db;
  }

  async all<T = Record<string, unknown>>(sql: string, params: readonly SqlParam[] = []): Promise<T[]> {
    const stmt = this.db.prepare(sql).bind(...params);
    const res = await stmt.all<T>();
    return res.results ?? [];
  }

  async get<T = Record<string, unknown>>(sql: string, params: readonly SqlParam[] = []): Promise<T | null> {
    const stmt = this.db.prepare(sql).bind(...params);
    return (await stmt.first<T>()) ?? null;
  }

  async run(sql: string, params: readonly SqlParam[] = []): Promise<RunResult> {
    const stmt = this.db.prepare(sql).bind(...params);
    const res = await stmt.run();
    return {
      changes: Number(res.meta?.changes ?? 0),
      lastInsertRowid: res.meta?.last_row_id ?? 0,
    };
  }

  async exec(sql: string): Promise<void> {
    await this.db.exec(sql);
  }

  async transaction<T>(fn: () => Promise<T>): Promise<T> {
    // Sur Cloudflare D1, privilégier D1Database.batch() pour les écritures atomiques groupées.
    return fn();
  }

  async close(): Promise<void> {
    // Connexion gérée par le runtime Cloudflare Workers.
  }
}
