// 每用户 DO 的备份/恢复。只导出领域表，不用 SQLite 文件级复制；
// 导入在同一事务里重建全部表，并保留当前 DO 已有的 handoff 墓碑，
// 防止旧备份把隐私删除过的标题/正文复活。
import { TABLES, SCHEMA_VERSION } from './schema';
import { BadRequestError, type DbStorage, type SqlDb, type SqlValue } from './tx';
import {
  enforceHandoffTombstones,
  enforceItemDeletedTombstones,
  listHandoffTombstones,
  listItemDeletedTombstones,
} from './behavior';

export const MAX_DUMP_BYTES = 24 * 1024 * 1024;

export interface UserDump {
  schemaVersion: number;
  tables: Record<string, Record<string, SqlValue>[]>;
}

function tableColumns(sql: SqlDb, table: string): string[] {
  return sql
    .prepare(`PRAGMA table_info("${table}")`)
    .all<{ name: string }>()
    .map((row) => row.name);
}

/** 导出全部领域表（含 meta 中的 handoff 绑定、用户编辑所有权与墓碑）。 */
export function exportDump(storage: DbStorage, maxBytes = MAX_DUMP_BYTES): UserDump {
  const tables: Record<string, Record<string, SqlValue>[]> = {};
  for (const table of TABLES) {
    tables[table] = storage.sql.prepare(`SELECT * FROM "${table}"`).all<Record<string, SqlValue>>();
  }
  const dump = { schemaVersion: SCHEMA_VERSION, tables };
  const size = new TextEncoder().encode(JSON.stringify(dump)).byteLength;
  if (size > maxBytes) {
    throw new BadRequestError(
      `dump is ${size} bytes, exceeds ${maxBytes}-byte RPC cap; export per-table backups instead`,
    );
  }
  return dump;
}

/**
 * 用 dump 替换当前 DO 的全部领域表。当前 DO 的 handoff 墓碑是删除事实，
 * 导入后重新压回，避免旧快照复活已删除的标题/正文。
 */
export function importDump(storage: DbStorage, dump: UserDump): { tables: number; rows: number } {
  if (!dump || typeof dump !== 'object') throw new BadRequestError('dump is required');
  if (dump.schemaVersion !== SCHEMA_VERSION) {
    throw new BadRequestError(`unsupported dump schema version: ${String(dump.schemaVersion)}`);
  }
  const inputTables = dump.tables;
  if (!inputTables || typeof inputTables !== 'object' || Array.isArray(inputTables)) {
    throw new BadRequestError('dump.tables is required');
  }
  const known = new Set<string>(TABLES);
  for (const name of Object.keys(inputTables)) {
    if (!known.has(name)) throw new BadRequestError(`unknown dump table: ${name}`);
    if (!Array.isArray(inputTables[name])) throw new BadRequestError(`dump table ${name} must be an array`);
  }

  return storage.transaction(() => {
    const sql = storage.sql;
    const tombstones = listHandoffTombstones(sql);
    const itemDeletes = listItemDeletedTombstones(sql);
    for (const table of TABLES) sql.prepare(`DELETE FROM "${table}"`).run();

    let rows = 0;
    for (const table of TABLES) {
      const tableRows = inputTables[table] ?? [];
      if (!tableRows.length) continue;
      const columns = tableColumns(sql, table);
      const allowed = new Set(columns);
      for (const row of tableRows) {
        const keys = Object.keys(row).filter((key) => allowed.has(key));
        if (!keys.length) continue;
        const placeholders = keys.map(() => '?').join(', ');
        sql
          .prepare(`INSERT INTO "${table}" (${keys.map((key) => `"${key}"`).join(', ')}) VALUES (${placeholders})`)
          .run(...keys.map((key) => row[key]));
        rows += 1;
      }
    }

    // 空备份/旧备份也必须保留当前删除墓碑。
    enforceHandoffTombstones(sql, tombstones);
    enforceItemDeletedTombstones(sql, itemDeletes);

    const cursor = sql.prepare('SELECT 1 AS present FROM behavior_cursors WHERE id = 1').get();
    if (!cursor) {
      sql
        .prepare(
          `INSERT INTO behavior_cursors (id, head_cursor, oldest_cursor, updated_at)
           VALUES (1, 0, 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`,
        )
        .run();
    }
    return { tables: Object.keys(inputTables).length, rows };
  });
}

/** DO 数据清空校验：除 meta.schema_version 外不允许残留任何行。 */
export function dumpIsEmpty(dump: UserDump): boolean {
  for (const [table, rows] of Object.entries(dump.tables)) {
    // 废弃的 DO 表不再是删除能力来源，旧 DO 残留的 receipt_hash 不阻止“用户数据已清空”判定。
    if (table === 'deletion_receipts') continue;
    if (table === 'meta') {
      const extra = rows.filter((row) => row.key !== 'schema_version');
      if (extra.length) return false;
      continue;
    }
    if (rows.length) return false;
  }
  return true;
}
