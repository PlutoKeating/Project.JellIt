// Task 3：D1 跨用户索引与管理元数据。
// 用 node:sqlite 跑真实迁移与 SQL（不是按语句字符串打补丁的假 D1），验证：
// 幂等键、按 sub 隔离、对象枚举、删除索引、无正文字段，以及 /admin/api/meta 读 D1。
import { afterEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { makeApp } from '../src/app';
import type { Env } from '../src/config';
import { subHash } from '../src/lib/causally';
import { createSessionToken } from '../src/lib/admin-auth';
import {
  clearDueWindow,
  deleteIndexes,
  ensureAccount,
  isDeleted,
  listObjects,
  markDeleted,
  putDueWindow,
  putObject,
  registerDevice,
} from '../src/meta/d1';

const MIGRATIONS = ['0000_account_deletion.sql', '0001_meta.sql'].map((name) =>
  readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8'),
);

type MetaD1 = Pick<D1Database, 'prepare' | 'batch'>;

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
    const row = this.db.prepare(this.sql).get(...(this.params as never[]));
    return (row as T | undefined) ?? null;
  }

  async all<T = Record<string, unknown>>() {
    return { results: this.db.prepare(this.sql).all(...(this.params as never[])) as T[], success: true, meta: {} };
  }

  async run() {
    const result = this.db.prepare(this.sql).run(...(this.params as never[]));
    return { success: true, meta: { changes: Number(result.changes), last_row_id: Number(result.lastInsertRowid) } };
  }

  execute() {
    if (/^\s*(select|with|pragma)\b/i.test(this.sql) || /\breturning\b/i.test(this.sql)) {
      const results = this.db.prepare(this.sql).all(...(this.params as never[])) as Record<string, unknown>[];
      return { results, success: true, meta: { changes: 0 } };
    }
    const result = this.db.prepare(this.sql).run(...(this.params as never[]));
    return {
      results: [] as Record<string, unknown>[],
      success: true,
      meta: { changes: Number(result.changes), last_row_id: Number(result.lastInsertRowid) },
    };
  }
}

/** 最小 D1 门面：只实现 meta/d1.ts 用到的 prepare/batch。 */
class SqliteD1 {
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

const openDbs: DatabaseSync[] = [];
afterEach(() => {
  for (const db of openDbs.splice(0)) db.close();
});

function fresh(): { sqlite: DatabaseSync; db: MetaD1 } {
  const sqlite = new DatabaseSync(':memory:');
  openDbs.push(sqlite);
  for (const migration of MIGRATIONS) sqlite.exec(migration);
  const d1 = new SqliteD1(sqlite) as unknown as MetaD1;
  return { sqlite, db: d1 };
}

function columns(sqlite: DatabaseSync, table: string): string[] {
  return sqlite
    .prepare(`PRAGMA table_info(${table})`)
    .all()
    .map((row) => String(row.name));
}

function count(sqlite: DatabaseSync, table: string): number {
  return Number(sqlite.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n);
}

const SHA = 'a'.repeat(64);

describe('D1 迁移：跨用户索引与管理元数据', () => {
  it('建出六张表，且不重建 Task 1 的删除表', () => {
    const { sqlite } = fresh();

    expect(columns(sqlite, 'accounts')).toEqual(['sub_hash', 'status', 'created_at']);
    expect(columns(sqlite, 'devices')).toEqual(['sub_hash', 'device_id', 'platform', 'push_token', 'last_seen']);
    expect(columns(sqlite, 'due_windows')).toEqual(['sub_hash', 'item_id', 'window_id', 'start_at', 'end_at', 'state']);
    expect(columns(sqlite, 'object_index')).toEqual([
      'sub_hash',
      'object_key',
      'kind',
      'bytes',
      'sha256',
      'created_at',
      'deleted_at',
    ]);
    expect(columns(sqlite, 'usage_log')).toEqual(['id', 'sub_hash', 'kind', 'quantity', 'created_at']);
    expect(columns(sqlite, 'admin_config')).toEqual(['key', 'value', 'version', 'updated_at']);

    // Task 1 的表仍在，由 0001 消费而不是重定义。
    expect(columns(sqlite, 'deleted_subs')).toEqual(['sub_hash', 'deleted_at']);
    expect(columns(sqlite, 'pending_deletions')).toEqual([
      'sub_hash',
      'sub',
      'jti',
      'state',
      'created_at',
      'completed_at',
      'last_error',
    ]);
    const metaSql = MIGRATIONS[1] ?? '';
    expect(metaSql).not.toMatch(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+(deleted_subs|pending_deletions)/i);
  });

  it('没有任何正文字段（标题、正文、原因、payload）', () => {
    const { sqlite } = fresh();
    const forbidden = /^(title|name|text|raw_text|content|payload|body|message|reason|reason_text|note|transcript)$/i;
    const tables = ['accounts', 'devices', 'due_windows', 'object_index', 'usage_log', 'admin_config'];
    const leaks = tables.flatMap((table) => columns(sqlite, table).filter((column) => forbidden.test(column)));
    expect(leaks).toEqual([]);
  });

  it('挂上按 sub 与到期时间的索引', () => {
    const { sqlite } = fresh();
    const indexes = (table: string): string[] =>
      sqlite
        .prepare(`PRAGMA index_list(${table})`)
        .all()
        .map((row) => String(row.name));

    expect(indexes('devices').some((name) => name.includes('devices_sub'))).toBe(true);
    expect(indexes('due_windows').some((name) => name.includes('due_windows_due'))).toBe(true);
    expect(indexes('object_index').some((name) => name.includes('object_index_sub'))).toBe(true);
    expect(indexes('usage_log').some((name) => name.includes('usage_log_sub'))).toBe(true);
  });
});

describe('账号与设备索引', () => {
  it('ensureAccount 幂等：重复调用不新建、不改 created_at', async () => {
    const { sqlite, db } = fresh();
    const sub = 'user-account';

    const first = await ensureAccount(db, sub, 1_000);
    const second = await ensureAccount(db, sub, 9_000);

    expect(first).toEqual({ sub_hash: await subHash(sub), status: 'active', created_at: 1_000 });
    expect(second).toEqual(first);
    expect(count(sqlite, 'accounts')).toBe(1);
  });

  it('ensureAccount 按 sub 隔离，只存 sub_hash', async () => {
    const { sqlite, db } = fresh();
    await ensureAccount(db, 'alice', 1_000);
    await ensureAccount(db, 'bob', 1_000);

    expect(count(sqlite, 'accounts')).toBe(2);
    const hashes = sqlite
      .prepare('SELECT sub_hash FROM accounts ORDER BY sub_hash')
      .all()
      .map((row) => String(row.sub_hash));
    expect(hashes).not.toContain('alice');
    expect(hashes).not.toContain('bob');
    expect(hashes).toEqual([await subHash('alice'), await subHash('bob')].sort());
  });

  it('registerDevice 以 (sub, device) 为幂等键，更新 token 与 last_seen', async () => {
    const { sqlite, db } = fresh();
    const sub = 'user-device';

    await registerDevice(db, sub, { deviceId: 'phone', platform: 'ios', pushToken: 'tok-1', lastSeen: 100 });
    const updated = await registerDevice(db, sub, {
      deviceId: 'phone',
      platform: 'ios',
      pushToken: 'tok-2',
      lastSeen: 200,
    });

    expect(updated.push_token).toBe('tok-2');
    expect(updated.last_seen).toBe(200);
    expect(count(sqlite, 'devices')).toBe(1);

    await registerDevice(db, 'other-user', { deviceId: 'phone', platform: 'android', lastSeen: 300 });
    expect(count(sqlite, 'devices')).toBe(2);
  });
});

describe('到期窗口索引', () => {
  it('putDueWindow 幂等更新，clearDueWindow 只清自己的行', async () => {
    const { sqlite, db } = fresh();
    const alice = 'alice-window';
    const bob = 'bob-window';

    await putDueWindow(db, alice, {
      itemId: 'item-1',
      windowId: 'win-1',
      startAt: 1_000,
      endAt: 2_000,
      state: 'scheduled',
    });
    await putDueWindow(db, alice, {
      itemId: 'item-1',
      windowId: 'win-1',
      startAt: 1_500,
      endAt: 2_500,
      state: 'delivered',
    });
    await putDueWindow(db, bob, {
      itemId: 'item-1',
      windowId: 'win-1',
      startAt: 3_000,
      endAt: 4_000,
      state: 'scheduled',
    });

    expect(count(sqlite, 'due_windows')).toBe(2);

    expect(await clearDueWindow(db, alice, 'win-1')).toBe(true);
    expect(await clearDueWindow(db, alice, 'win-1')).toBe(false);
    expect(count(sqlite, 'due_windows')).toBe(1);

    const left = sqlite.prepare('SELECT sub_hash, state FROM due_windows').get();
    expect(left?.sub_hash).toBe(await subHash(bob));
    expect(left?.state).toBe('scheduled');
  });
});

describe('对象索引', () => {
  it('putObject 幂等，listObjects 只列自己且按创建顺序', async () => {
    const { sqlite, db } = fresh();
    const alice = 'alice-objects';
    const bob = 'bob-objects';
    const alicePrefix = `u/${await subHash(alice)}`;

    await putObject(db, alice, {
      objectKey: `${alicePrefix}/attachments/a`,
      kind: 'attachment',
      bytes: 10,
      sha256: SHA,
      createdAt: 200,
    });
    const updated = await putObject(db, alice, {
      objectKey: `${alicePrefix}/attachments/a`,
      kind: 'attachment',
      bytes: 12,
      sha256: 'b'.repeat(64),
      createdAt: 900,
    });
    await putObject(db, alice, {
      objectKey: `${alicePrefix}/exports/b`,
      kind: 'export',
      bytes: 3,
      sha256: SHA,
      createdAt: 100,
    });
    await putObject(db, bob, {
      objectKey: `u/${await subHash(bob)}/attachments/a`,
      kind: 'attachment',
      bytes: 5,
      sha256: SHA,
      createdAt: 100,
    });

    expect(updated.bytes).toBe(12);
    expect(updated.created_at).toBe(200);
    expect(count(sqlite, 'object_index')).toBe(3);

    const aliceObjects = await listObjects(db, alice);
    expect(aliceObjects.map((row) => row.object_key)).toEqual([
      `${alicePrefix}/exports/b`,
      `${alicePrefix}/attachments/a`,
    ]);
    expect(await listObjects(db, bob)).toHaveLength(1);
  });

  it('拒绝含原始 sub 的对象键与非 sha256 指纹', async () => {
    const { db } = fresh();
    const sub = 'user-secret-sub';

    await expect(
      putObject(db, sub, { objectKey: `u/${sub}/attachments/a`, kind: 'attachment', bytes: 1, sha256: SHA }),
    ).rejects.toThrow(/raw sub/);
    await expect(
      putObject(db, sub, { objectKey: 'u/x/attachments/a', kind: 'attachment', bytes: 1, sha256: 'short' }),
    ).rejects.toThrow(/sha256/);
  });

  it('deleteIndexes 幂等软删并返回全部键，重放仍能枚举对象', async () => {
    const { sqlite, db } = fresh();
    const sub = 'user-delete-objects';
    const prefix = `u/${await subHash(sub)}`;
    await putObject(db, sub, { objectKey: `${prefix}/attachments/a`, kind: 'attachment', bytes: 4, sha256: SHA });
    await putObject(db, sub, { objectKey: `${prefix}/exports/b`, kind: 'export', bytes: 6, sha256: SHA });

    const first = await deleteIndexes(db, sub, 5_000);
    expect(first.objectKeys).toEqual([`${prefix}/attachments/a`, `${prefix}/exports/b`]);
    expect(await listObjects(db, sub)).toEqual([]);
    expect(await listObjects(db, sub, { includeDeleted: true })).toHaveLength(2);

    const replay = await deleteIndexes(db, sub, 6_000);
    expect(replay.objectKeys).toEqual(first.objectKeys);
    const deletedAt = sqlite.prepare('SELECT deleted_at FROM object_index ORDER BY object_key').all();
    expect(deletedAt.map((row) => row.deleted_at)).toEqual([5_000, 5_000]);
  });
});

describe('账号删除索引', () => {
  it('markDeleted 写墓碑与账号状态，幂等且按 sub 隔离', async () => {
    const { sqlite, db } = fresh();
    const sub = 'user-deleted';
    await ensureAccount(db, sub, 1_000);
    await ensureAccount(db, 'user-alive', 1_000);

    await markDeleted(db, sub, 2_000);
    await markDeleted(db, sub, 9_000);

    expect(await isDeleted(db, sub)).toBe(true);
    expect(await isDeleted(db, 'user-alive')).toBe(false);

    const tombstone = sqlite.prepare('SELECT sub_hash, deleted_at FROM deleted_subs').all();
    expect(tombstone).toEqual([{ sub_hash: await subHash(sub), deleted_at: 2_000 }]);
    const account = sqlite.prepare('SELECT status FROM accounts WHERE sub_hash = ?').get(await subHash(sub));
    expect(account?.status).toBe('deleted');
    // markDeleted 只落 D1 索引，不伪造待执行的清理任务（任务由 Task 1 的删除事件创建）。
    expect(count(sqlite, 'pending_deletions')).toBe(0);
  });

  it('删除索引后按 sub 清掉设备与到期窗口', async () => {
    const { sqlite, db } = fresh();
    const sub = 'user-purge-indexes';
    await registerDevice(db, sub, { deviceId: 'phone', platform: 'ios', lastSeen: 100 });
    await putDueWindow(db, sub, { itemId: 'i', windowId: 'w', startAt: 1, endAt: 2, state: 'scheduled' });
    await registerDevice(db, 'user-keep', { deviceId: 'phone', platform: 'ios', lastSeen: 100 });

    await deleteIndexes(db, sub, 3_000);

    expect(count(sqlite, 'devices')).toBe(1);
    expect(count(sqlite, 'due_windows')).toBe(0);
  });
});

describe('admin 元数据只在 D1 侧', () => {
  const envFor = (db: MetaD1): Env =>
    ({ DB: db, SESSION_SECRET: 'test-secret', APP_ENV: 'test' }) as unknown as Env;

  it('未登录 401，登录后读取 D1 汇总', async () => {
    const { db } = fresh();
    const env = envFor(db);
    const app = makeApp(env);

    const denied = await app.request('/admin/api/meta', {}, env);
    expect(denied.status).toBe(401);

    await ensureAccount(db, 'meta-user', 1_000);
    await registerDevice(db, 'meta-user', { deviceId: 'phone', platform: 'ios', lastSeen: 2_000 });
    await putDueWindow(db, 'meta-user', { itemId: 'i', windowId: 'w', startAt: 1, endAt: 2, state: 'scheduled' });
    await putObject(db, 'meta-user', { objectKey: 'u/abc/attachments/a', kind: 'attachment', bytes: 42, sha256: SHA });

    const token = await createSessionToken('test-secret', 'admin');
    const res = await app.request('/admin/api/meta', { headers: { Cookie: `jnify_admin=${token}` } }, env);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      accounts: { active: 1, deleted: 0 },
      devices: 1,
      dueWindows: 1,
      objects: { live: 1, bytes: 42 },
      usage24h: 0,
    });
  });
});
