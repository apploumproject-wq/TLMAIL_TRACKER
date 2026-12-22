import type { DatabaseAdapter, RunResult, SqlParam } from './adapter.ts';

/** Minimal structural types for the Cloudflare D1 binding. */
export interface D1PreparedStatementLike {
  bind(...values: SqlParam[]): D1PreparedStatementLike;
  all<T = Record<string, unknown>>(): Promise<{ results?: T[] }>;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  run(): Promise<{ meta?: { changes?: number; last_row_id?: number } }>;
}

export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike;
  exec(query: string): Promise<unknown>;
  batch(statements: D1PreparedStatementLike[]): Promise<Array<{ meta?: { changes?: number; last_row_id?: number } }>>;
}

export class D1Adapter implements DatabaseAdapter {
  readonly driver = 'd1' as const;

  constructor(private readonly db: D1DatabaseLike) {}

  async all<T = Record<string, unknown>>(sql: string, params: readonly SqlParam[] = []): Promise<T[]> {
    const result = await this.db.prepare(sql).bind(...params).all<T>();
    return result.results ?? [];
  }

  async get<T = Record<string, unknown>>(sql: string, params: readonly SqlParam[] = []): Promise<T | null> {
    return (await this.db.prepare(sql).bind(...params).first<T>()) ?? null;
  }

  async run(sql: string, params: readonly SqlParam[] = []): Promise<RunResult> {
    const result = await this.db.prepare(sql).bind(...params).run();
    return {
      changes: Number(result.meta?.changes ?? 0),
      lastInsertRowid: result.meta?.last_row_id ?? 0,
    };
  }

  async exec(sql: string): Promise<void> {
    await this.db.exec(sql);
  }

  /**
   * D1 does not expose interactive BEGIN/COMMIT transactions.
   * Use batch() for operations that must be atomic. Repository workflows that
   * need intermediate reads remain retryable through their idempotency checks.
   */
  async transaction<T>(fn: () => Promise<T>): Promise<T> {
    return fn();
  }

  async batch(statements: Array<{ sql: string; params?: readonly SqlParam[] }>): Promise<RunResult[]> {
    if (statements.length === 0) return [];
    const prepared = statements.map(({ sql, params = [] }) => this.db.prepare(sql).bind(...params));
    const results = await this.db.batch(prepared);
    return results.map((result) => ({
      changes: Number(result.meta?.changes ?? 0),
      lastInsertRowid: result.meta?.last_row_id ?? 0,
    }));
  }

  async close(): Promise<void> {
    // D1 lifecycle is managed by the Workers runtime.
  }
}
