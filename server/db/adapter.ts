export type SqlParam = string | number | bigint | Uint8Array | null;

export interface RunResult {
  changes: number;
  lastInsertRowid: number | bigint;
}

/**
 * Interface d'accès aux données indépendante du moteur SQL.
 * Conçue pour permettre le remplacement de SQLite local par Cloudflare D1
 * sans modifier les dépôts métier ni les contrôleurs REST.
 */
export interface DatabaseAdapter {
  readonly driver: 'sqlite' | 'd1';
  all<T = Record<string, unknown>>(sql: string, params?: readonly SqlParam[]): Promise<T[]>;
  get<T = Record<string, unknown>>(sql: string, params?: readonly SqlParam[]): Promise<T | null>;
  run(sql: string, params?: readonly SqlParam[]): Promise<RunResult>;
  exec(sql: string): Promise<void>;
  transaction<T>(fn: () => Promise<T>): Promise<T>;
  batch?(statements: Array<{ sql: string; params?: readonly SqlParam[] }>): Promise<RunResult[]>;
  close(): Promise<void>;
}
