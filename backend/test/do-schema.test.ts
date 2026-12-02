// 每用户 Durable Object 的 SQLite schema：表齐全、幂等、版本记录、事件表不带正文列。
import { afterEach, describe, expect, it } from 'vitest';
import { SCHEMA_VERSION, TABLES, initSchema } from '../src/do/schema';
import { openNodeStorage } from './helpers/node-storage';

let closers: (() => void)[] = [];
afterEach(() => {
  for (const close of closers) close();
  closers = [];
});

function fresh() {
  const { db, storage } = openNodeStorage();
  closers.push(() => db.close());
  return { db, storage };
}

describe('UserHub SQLite schema', () => {
  it('creates every domain table and records the schema version', () => {
    const { storage } = fresh();
    initSchema(storage.sql);

    const tables = storage.sql
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all<{ name: string }>()
      .map((row) => row.name)
      .sort();

    expect(tables).toEqual([...TABLES].sort());
    expect(TABLES).toHaveLength(21);

    const version = storage.sql.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get<{ value: string }>();
    expect(version?.value).toBe(String(SCHEMA_VERSION));

    const cursor = storage.sql.prepare('SELECT head_cursor, oldest_cursor FROM behavior_cursors WHERE id = 1').get<{ head_cursor: number; oldest_cursor: number }>();
    expect(cursor).toEqual({ head_cursor: 0, oldest_cursor: 1 });
  });

  it('is idempotent and keeps existing rows', () => {
    const { storage } = fresh();
    initSchema(storage.sql);
    storage.sql.prepare("INSERT INTO meta (key, value, updated_at) VALUES ('sentinel', 'keep-me', '2026-12-02T00:00:00.000Z')").run();
    storage.sql.prepare("UPDATE meta SET value = '9' WHERE key = 'schema_version'").run();

    initSchema(storage.sql);

    expect(storage.sql.prepare("SELECT value FROM meta WHERE key = 'sentinel'").get<{ value: string }>()?.value).toBe('keep-me');
    expect(storage.sql.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get<{ value: string }>()?.value).toBe(String(SCHEMA_VERSION));
    expect(storage.sql.prepare('SELECT count(*) AS c FROM meta').get<{ c: number }>()?.c).toBe(2);
  });

  it('keeps behavior_events free of title and raw text columns', () => {
    const { storage } = fresh();
    initSchema(storage.sql);
    const columns = storage.sql
      .prepare('PRAGMA table_info(behavior_events)')
      .all<{ name: string }>()
      .map((row) => row.name);
    expect(columns).toContain('event_id');
    expect(columns).toContain('tombstone');
    expect(columns).not.toContain('title');
    expect(columns).not.toContain('raw_text');
    expect(columns).not.toContain('payload_text');

    const outbox = storage.sql
      .prepare('PRAGMA table_info(outbox)')
      .all<{ name: string }>()
      .map((row) => row.name);
    expect(outbox).toContain('event_id');
    expect(outbox).toContain('payload');
  });
});
