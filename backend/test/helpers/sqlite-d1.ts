// node:sqlite 的 D1 门面，只给单测用；生产走真实 D1。
// 用来在进程内跑真实 migrations 与 meta/d1.ts 的 SQL，而不是按语句打补丁。
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

type SqlValue = string | number | bigint | null | Uint8Array;

class SqliteStatement {
  constructor(
    private readonly db: DatabaseSync,
    readonly sql: string,
    readonly params: unknown[] = [],
  ) {}

  bind(...params: unknown[]) {
    return new SqliteStatement(this.db, this.sql, params);
  }

  async first<T = Record<string, unknown>>(): Promise<T | null> {
    const row = this.db.prepare(this.sql).get(...(this.params as SqlValue[]));
    return (row as T | undefined) ?? null;
  }

  async all<T = Record<string, unknown>>() {
    return {
      results: this.db.prepare(this.sql).all(...(this.params as SqlValue[])) as T[],
      success: true,
      meta: {},
    };
  }

  async run() {
    const result = this.db.prepare(this.sql).run(...(this.params as SqlValue[]));
    return { success: true, meta: { changes: Number(result.changes), last_row_id: Number(result.lastInsertRowid) } };
  }

  execute() {
    if (/^\s*(select|with|pragma)\b/i.test(this.sql) || /\breturning\b/i.test(this.sql)) {
      const results = this.db.prepare(this.sql).all(...(this.params as SqlValue[])) as Record<string, unknown>[];
      return { results, success: true, meta: { changes: 0 } };
    }
    const result = this.db.prepare(this.sql).run(...(this.params as SqlValue[]));
    return {
      results: [] as Record<string, unknown>[],
      success: true,
      meta: { changes: Number(result.changes), last_row_id: Number(result.lastInsertRowid) },
    };
  }
}

export class SqliteD1 {
  constructor(readonly sqlite: DatabaseSync) {}

  prepare(sql: string) {
    return new SqliteStatement(this.sqlite, sql);
  }

  async batch(statements: SqliteStatement[]) {
    this.sqlite.exec('BEGIN');
    try {
      const results = statements.map((statement) => statement.execute());
      this.sqlite.exec('COMMIT');
      return results;
    } catch (error) {
      this.sqlite.exec('ROLLBACK');
      throw error;
    }
  }
}

const MIGRATION_NAMES = [
  '0000_account_deletion.sql',
  '0001_meta.sql',
  '0002_usage_log_scoped_event.sql',
  '0003_account_deletion_barriers.sql',
  '0004_account_deletion_barrier_tokens.sql',
  '0005_deletion_receipts.sql',
];

/** 打开内存库并应用 migrations/ 下的全部脚本。 */
export function openMigratedD1(): { sqlite: DatabaseSync; d1: SqliteD1 } {
  const sqlite = new DatabaseSync(':memory:');
  for (const name of MIGRATION_NAMES) {
    sqlite.exec(readFileSync(new URL(`../../migrations/${name}`, import.meta.url), 'utf8'));
  }
  return { sqlite, d1: new SqliteD1(sqlite) };
}
