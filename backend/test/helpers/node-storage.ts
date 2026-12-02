// node:sqlite 版的 DbStorage：只给单元测试用。
// 生产环境走 Durable Object 的 ctx.storage.sql + transactionSync（src/do/tx.ts 的 durableStorage）。
// 放在 test/ 下是为了不让 Worker 打包进 node:sqlite。
import { DatabaseSync } from 'node:sqlite';
import type { DbStorage, SqlDb, SqlValue } from '../../src/do/tx';

export function openNodeStorage(path = ':memory:'): { db: DatabaseSync; storage: DbStorage } {
  const db = new DatabaseSync(path);
  const sql: SqlDb = {
    exec: (query) => {
      db.exec(query);
    },
    prepare: (query) => {
      const statement = db.prepare(query);
      return {
        run: (...params) => {
          const result = statement.run(...(params as never[]));
          return { changes: Number(result.changes) };
        },
        get: <T = Record<string, unknown>>(...params: SqlValue[]): T | undefined =>
          statement.get(...(params as never[])) as T | undefined,
        all: <T = Record<string, unknown>>(...params: SqlValue[]): T[] => statement.all(...(params as never[])) as T[],
      };
    },
  };
  return {
    db,
    storage: {
      sql,
      transaction: <T>(fn: () => T): T => {
        db.exec('BEGIN IMMEDIATE');
        try {
          const result = fn();
          db.exec('COMMIT');
          return result;
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
      },
    },
  };
}
