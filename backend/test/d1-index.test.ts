// Task 3：D1 跨用户索引与管理元数据。
// 用 node:sqlite 跑真实迁移与 SQL（不是按语句字符串打补丁的假 D1），验证：
// 幂等键、按 sub 隔离、对象枚举、删除索引、无正文字段、删除任务积压，以及 /admin/api/meta。
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { makeApp } from '../src/app';
import type { Env } from '../src/config';
import { ACCOUNT_PURGED, subHash } from '../src/lib/causally';
import { createSessionToken } from '../src/lib/admin-auth';
import { invalidateConfig } from '../src/lib/config-store';
import {
  accountDeletionBlocked,
  beginAccountDeletion,
  clearDueWindow,
  deleteIndexes,
  DELETION_ALERT_LAST_KEY,
  ensureAccount,
  finishAccountDeletion,
  isDeleted,
  listObjects,
  markAccountDeletionFailed,
  markDeleted,
  pendingDeletionBacklog,
  purgeObjectIndexes,
  putDueWindow,
  putObject,
  registerDevice,
  reserveObject,
} from '../src/meta/d1';
import { invalidateAgentDocs, listAgentDocs } from '../src/services/agent-docs';

const smtpMock = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => false));
vi.mock('../src/lib/alerts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/alerts')>();
  return { ...actual, sendSmtpMail: smtpMock };
});

const MIGRATIONS = [
  '0000_account_deletion.sql',
  '0001_meta.sql',
  '0002_usage_log_scoped_event.sql',
  '0003_account_deletion_barriers.sql',
  '0004_account_deletion_barrier_tokens.sql',
  '0005_deletion_receipts.sql',
].map((name) =>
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
  vi.unstubAllGlobals();
  invalidateConfig('alerts');
  invalidateConfig('llm');
  invalidateConfig('agent_docs');
  invalidateAgentDocs();
  smtpMock.mockReset();
  smtpMock.mockResolvedValue(false);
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
const HOUR_MS = 3_600_000;

const adminCookie = async (secret = 'test-secret'): Promise<string> =>
  `jnify_admin=${await createSessionToken(secret, 'admin')}`;

function fakeExecutionCtx() {
  const tasks: Promise<unknown>[] = [];
  return {
    ctx: {
      waitUntil(task: Promise<unknown>) {
        tasks.push(task);
      },
      passThroughOnException() {},
    } as unknown as ExecutionContext,
    async drain() {
      await Promise.all(tasks.splice(0));
    },
  };
}

const insertPendingDeletion = (
  sqlite: DatabaseSync,
  hash: string,
  createdAt: number,
  options: { state?: string; completedAt?: number | null } = {},
) =>
  sqlite
    .prepare(
      'INSERT INTO pending_deletions (sub_hash, sub, jti, state, created_at, completed_at) VALUES (?, ?, ?, ?, ?, ?)',
    )
    .run(hash, `raw-${hash}`, `jti-${hash}`, options.state ?? 'pending', createdAt, options.completedAt ?? null);

const adminConfigRow = (sqlite: DatabaseSync, key: string): { value: string; version: number; updated_at: number } | undefined =>
  sqlite.prepare('SELECT value, version, updated_at FROM admin_config WHERE key = ?').get(key) as
    | { value: string; version: number; updated_at: number }
    | undefined;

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
    expect(columns(sqlite, 'usage_log')).toEqual(['id', 'sub_hash', 'event_id', 'kind', 'quantity', 'created_at']);
    expect(columns(sqlite, 'admin_config')).toEqual(['key', 'value', 'version', 'updated_at']);
    expect(columns(sqlite, 'account_deletion_barriers')).toEqual([
      'sub_hash',
      'state',
      'started_at',
      'updated_at',
      'last_error',
      'token',
    ]);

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

  it('挂上按 sub、到期时间与删除任务状态的索引', () => {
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
    expect(indexes('pending_deletions').some((name) => name.includes('pending_deletions_state'))).toBe(true);
  });

  it('0002 把 admin_config 的旧 ISO updated_at 归一为毫秒整数', () => {
    const { sqlite } = fresh();
    sqlite
      .prepare('INSERT INTO admin_config (key, value, version, updated_at) VALUES (?, ?, 1, ?)')
      .run('legacy', '{}', '2026-01-01T00:00:00.000Z');
    sqlite.exec(MIGRATIONS[2] ?? '');
    const row = sqlite.prepare("SELECT updated_at FROM admin_config WHERE key = 'legacy'").get() as {
      updated_at: unknown;
    };
    expect(row.updated_at).toBe(Date.UTC(2026, 0, 1));
    expect(Number.isInteger(row.updated_at)).toBe(true);
  });

  it('usage_log 允许空事件 id，同一账号同一事件只记一次、不同账号可复用同一事件 id', () => {
    const { sqlite } = fresh();
    const insert = (subHashValue: string, eventId: string | null) =>
      sqlite
        .prepare('INSERT INTO usage_log (sub_hash, event_id, kind, quantity, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(subHashValue, eventId, 'delivery', 1, 1);

    insert('sub-a', null);
    insert('sub-a', null);
    insert('sub-a', 'event-1');
    expect(() => insert('sub-a', 'event-1')).toThrow(/UNIQUE/i);
    // 0002 起唯一性按 (sub_hash, event_id)：B 不会被 A 的事件 id 挡住。
    insert('sub-b', 'event-1');
    expect(count(sqlite, 'usage_log')).toBe(4);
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

  it('listObjects 按 kind 过滤', async () => {
    const { db } = fresh();
    const sub = 'user-kind';
    const prefix = `u/${await subHash(sub)}`;
    await putObject(db, sub, { objectKey: `${prefix}/attachments/a`, kind: 'attachment', bytes: 1, sha256: SHA });
    await putObject(db, sub, { objectKey: `${prefix}/exports/b`, kind: 'export', bytes: 2, sha256: SHA });

    const exports = await listObjects(db, sub, { kind: 'export' });
    expect(exports.map((row) => row.object_key)).toEqual([`${prefix}/exports/b`]);
  });

  it('拒绝命名空间外的对象键与非 sha256 指纹', async () => {
    const { db } = fresh();
    const sub = 'user-secret-sub';

    // 不再做原始 sub 子串检查：短 sub 可能天然是 'u/' 或 'attachments' 的子串。
    // 归属只由 u/<sub_hash>/ 前缀证明；不带哈希前缀的键一律拒绝。
    await expect(
      putObject(db, sub, { objectKey: `u/${sub}/attachments/a`, kind: 'attachment', bytes: 1, sha256: SHA }),
    ).rejects.toThrow(/must be under u\//);
    await expect(
      putObject(db, sub, {
        objectKey: `u/${await subHash(sub)}/attachments/a`,
        kind: 'attachment',
        bytes: 1,
        sha256: 'short',
      }),
    ).rejects.toThrow(/sha256/);
  });

  it('对象键必须位于 u/<sub_hash>/ 命名空间，拒绝其他 sub 的键', async () => {
    const { sqlite, db } = fresh();
    const sub = 'namespace-owner';
    const otherHash = await subHash('namespace-other');

    await expect(
      putObject(db, sub, {
        objectKey: `u/${otherHash}/attachments/a`,
        kind: 'attachment',
        bytes: 1,
        sha256: SHA,
      }),
    ).rejects.toThrow(/must be under u\//);
    await expect(
      putObject(db, sub, { objectKey: 'attachments/a', kind: 'attachment', bytes: 1, sha256: SHA }),
    ).rejects.toThrow(/must be under u\//);
    expect(count(sqlite, 'object_index')).toBe(0);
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

describe('账号删除屏障', () => {
  it('barrier 存在时 reserveObject 拒绝；成功结束后恢复', async () => {
    const { sqlite, db } = fresh();
    const sub = 'barrier-user';
    const object = {
      objectKey: `u/${await subHash(sub)}/attachments/a`,
      kind: 'attachments',
      bytes: 1,
      sha256: SHA,
    };

    const first = await beginAccountDeletion(db, sub, 1_000);
    expect(await accountDeletionBlocked(db, sub)).toBe(true);
    expect(await reserveObject(db, sub, object)).toBe(false);
    expect(count(sqlite, 'object_index')).toBe(0);

    await finishAccountDeletion(db, sub, first.token);
    expect(await accountDeletionBlocked(db, sub)).toBe(false);
    expect(await reserveObject(db, sub, object)).toBe(true);
    expect(count(sqlite, 'object_index')).toBe(1);
    // 同一键再次预留是 upsert，不新增行；屏障不存在时允许。
    expect(await reserveObject(db, sub, { ...object, bytes: 2 })).toBe(true);
    expect(count(sqlite, 'object_index')).toBe(1);
    const row = sqlite
      .prepare('SELECT bytes FROM object_index WHERE sub_hash = ? AND object_key = ?')
      .get(await subHash(sub), object.objectKey);
    expect(row).toEqual({ bytes: 2 });
  });

  it('失败态保留屏障，重试 begin 会清掉 last_error 但仍保持阻塞', async () => {
    const { sqlite, db } = fresh();
    const sub = 'barrier-failed';
    const first = await beginAccountDeletion(db, sub, 1_000);
    await markAccountDeletionFailed(db, sub, first.token, 'r2 down', 2_000);
    expect(await accountDeletionBlocked(db, sub)).toBe(true);
    const failed = sqlite
      .prepare('SELECT state, last_error FROM account_deletion_barriers WHERE sub_hash = ?')
      .get(await subHash(sub));
    expect(failed).toEqual({ state: 'failed', last_error: 'r2 down' });

    await beginAccountDeletion(db, sub, 3_000);
    const retried = sqlite
      .prepare('SELECT state, last_error, started_at FROM account_deletion_barriers WHERE sub_hash = ?')
      .get(await subHash(sub));
    expect(retried).toEqual({ state: 'deleting', last_error: null, started_at: 3_000 });
    expect(await accountDeletionBlocked(db, sub)).toBe(true);
  });

  it('并发删除：旧 token 不能清除新屏障，也不能覆盖新错误', async () => {
    const { db } = fresh();
    const sub = 'barrier-overlap';
    const first = await beginAccountDeletion(db, sub, 1_000);
    const second = await beginAccountDeletion(db, sub, 2_000);
    expect(first.token).not.toBe(second.token);

    await markAccountDeletionFailed(db, sub, first.token, 'old run failed', 1_500);
    expect(await accountDeletionBlocked(db, sub)).toBe(true);

    await finishAccountDeletion(db, sub, first.token);
    expect(await accountDeletionBlocked(db, sub)).toBe(true);

    await finishAccountDeletion(db, sub, second.token);
    expect(await accountDeletionBlocked(db, sub)).toBe(false);
  });
});

describe('对象索引批量清理', () => {
  it('205 个键按 <=100 绑定参数分块删除，不触发 D1 参数上限', async () => {
    const { sqlite, db } = fresh();
    const sub = 'chunked-purge';
    const hash = await subHash(sub);
    const keys = Array.from({ length: 205 }, (_, i) => `u/${hash}/attachments/${i}`);
    const insert = sqlite.prepare(
      'INSERT INTO object_index (sub_hash, object_key, kind, bytes, sha256, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    );
    for (const key of keys) insert.run(hash, key, 'attachments', 1, SHA, 1);

    const bound: number[] = [];
    const tracked = {
      prepare(sql: string) {
        const statement = db.prepare(sql);
        return {
          bind(...args: unknown[]) {
            bound.push(args.length);
            return statement.bind(...args);
          },
        };
      },
      batch: db.batch.bind(db),
    };

    expect(await purgeObjectIndexes(tracked as never, sub, keys)).toBe(205);
    expect(bound.length).toBeGreaterThan(1);
    expect(bound.every((count) => count <= 100)).toBe(true);
    const left = sqlite.prepare('SELECT count(*) AS n FROM object_index').get() as { n: number };
    expect(Number(left.n)).toBe(0);
  });
});

describe('删除任务积压', () => {
  it('按 state 计数，只对 completed_at IS NULL 的行计算年龄与 24h 阈值', async () => {
    const { sqlite, db } = fresh();
    const now = 100 * HOUR_MS;
    insertPendingDeletion(sqlite, 'a', now - 30 * HOUR_MS);
    insertPendingDeletion(sqlite, 'b', now - 10 * HOUR_MS);
    insertPendingDeletion(sqlite, 'c', now - 40 * HOUR_MS, {
      state: 'complete',
      completedAt: now - 39 * HOUR_MS,
    });
    // 状态还没改成 complete，但 completed_at 已落：按 Task 8 语义算完成，不再计入积压。
    insertPendingDeletion(sqlite, 'd', now - 35 * HOUR_MS, { completedAt: now - 5 * HOUR_MS });

    expect(await pendingDeletionBacklog(db, now)).toEqual({
      total: 4,
      byState: { pending: 3, complete: 1 },
      open: 2,
      oldestAgeMs: 30 * HOUR_MS,
      olderThan24h: 1,
    });
  });

  it('空积压返回空计数与 null 年龄', async () => {
    const { db } = fresh();
    expect(await pendingDeletionBacklog(db, 5_000)).toEqual({
      total: 0,
      byState: {},
      open: 0,
      oldestAgeMs: null,
      olderThan24h: 0,
    });
  });
});

describe('admin 元数据只在 D1 侧', () => {
  const envFor = (db: MetaD1 | undefined): Env =>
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
    await putObject(db, 'meta-user', {
      objectKey: `u/${await subHash('meta-user')}/attachments/a`,
      kind: 'attachment',
      bytes: 42,
      sha256: SHA,
    });

    const res = await app.request(
      '/admin/api/meta',
      { headers: { Cookie: await adminCookie() } },
      env,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      accounts: { active: 1, deleted: 0 },
      devices: 1,
      dueWindows: 1,
      objects: { live: 1, bytes: 42 },
      usage24h: 0,
      pendingDeletions: { total: 0, byState: {}, open: 0, oldestAgeMs: null, olderThan24h: 0 },
      deletionAlert: { scheduled: false, reason: 'none' },
      configBackfill: {
        legacy_source_configured: false,
        admin_config_rows: 0,
        missing_keys: [],
        needs_backfill: false,
      },
    });
  });

  it('超过 24h 时后台调度告警；GET 不等待发送，成功后 24h 内不重复', async () => {
    const { sqlite, db } = fresh();
    insertPendingDeletion(sqlite, 'stale', Date.now() - 25 * HOUR_MS);
    const env = { ...envFor(db), GH_PAT: 'gh-token' } as Env;
    const calls: { url: string; body: string }[] = [];
    let releaseSend: (() => void) | undefined;
    const sendGate = new Promise<void>((resolve) => {
      releaseSend = resolve;
    });
    vi.stubGlobal('fetch', async (url: unknown, init?: RequestInit) => {
      calls.push({ url: String(url), body: String(init?.body ?? '') });
      await sendGate;
      return new Response('{}', { status: 201 });
    });
    const { ctx, drain } = fakeExecutionCtx();
    const app = makeApp(env);

    const first = await app.request(
      '/admin/api/meta',
      { headers: { Cookie: await adminCookie() } },
      env,
      ctx,
    );
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as {
      pendingDeletions: { olderThan24h: number; oldestAgeMs: number };
      deletionAlert: { scheduled: boolean; reason: string };
    };
    expect(firstBody.pendingDeletions.olderThan24h).toBe(1);
    expect(firstBody.pendingDeletions.oldestAgeMs).toBeGreaterThanOrEqual(25 * HOUR_MS);
    expect(firstBody.deletionAlert).toEqual({ scheduled: true, reason: 'scheduled' });
    // 发送仍挂在 gate 上时 GET 已经返回：告警在 waitUntil 里跑，不内联等待。
    expect(calls).toHaveLength(1);

    releaseSend?.();
    await drain();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toContain('api.github.com');
    expect(calls[0]?.body).toContain('24');
    const recorded = adminConfigRow(sqlite, DELETION_ALERT_LAST_KEY);
    expect(recorded).toBeDefined();
    expect(Number(recorded?.value)).toBeGreaterThan(Date.now() - 60_000);

    const second = await app.request(
      '/admin/api/meta',
      { headers: { Cookie: await adminCookie() } },
      env,
      ctx,
    );
    expect(second.status).toBe(200);
    const secondBody = (await second.json()) as { deletionAlert: { scheduled: boolean; reason: string } };
    expect(secondBody.deletionAlert).toEqual({ scheduled: false, reason: 'cooldown' });
    await drain();
    expect(calls).toHaveLength(1);
  });

  it('冷却期结束后再次发送', async () => {
    const { sqlite, db } = fresh();
    insertPendingDeletion(sqlite, 'stale', Date.now() - 30 * HOUR_MS);
    const previous = Date.now() - 25 * HOUR_MS;
    sqlite
      .prepare('INSERT INTO admin_config (key, value, version, updated_at) VALUES (?, ?, 1, ?)')
      .run(DELETION_ALERT_LAST_KEY, String(previous), previous);
    const env = { ...envFor(db), GH_PAT: 'gh-token' } as Env;
    const calls: string[] = [];
    vi.stubGlobal('fetch', async (url: unknown) => {
      calls.push(String(url));
      return new Response('{}', { status: 201 });
    });
    const { ctx, drain } = fakeExecutionCtx();

    const res = await makeApp(env).request(
      '/admin/api/meta',
      { headers: { Cookie: await adminCookie() } },
      env,
      ctx,
    );
    expect(res.status).toBe(200);
    expect(((await res.json()) as { deletionAlert: { scheduled: boolean } }).deletionAlert.scheduled).toBe(true);
    await drain();

    expect(calls).toHaveLength(1);
    const recorded = adminConfigRow(sqlite, DELETION_ALERT_LAST_KEY);
    expect(Number(recorded?.value)).toBeGreaterThan(previous);
    expect(recorded?.version).toBe(2);
  });

  it('AlertConfig.enabled=false 时不发送、不记冷却', async () => {
    const { sqlite, db } = fresh();
    insertPendingDeletion(sqlite, 'stale', Date.now() - 25 * HOUR_MS);
    sqlite
      .prepare('INSERT INTO admin_config (key, value, version, updated_at) VALUES (?, ?, 1, ?)')
      .run('alerts', JSON.stringify({ enabled: false, complaintRateThreshold: 0.1, degradationRateThreshold: 0.3, toEmail: 'ops@example.com' }), Date.now());
    const env = { ...envFor(db), GH_PAT: 'gh-token' } as Env;
    invalidateConfig('alerts');
    const calls: string[] = [];
    vi.stubGlobal('fetch', async (url: unknown) => {
      calls.push(String(url));
      return new Response('{}', { status: 201 });
    });
    const { ctx, drain } = fakeExecutionCtx();

    const res = await makeApp(env).request(
      '/admin/api/meta',
      { headers: { Cookie: await adminCookie() } },
      env,
      ctx,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { deletionAlert: { scheduled: boolean; reason: string } };
    expect(body.deletionAlert).toEqual({ scheduled: false, reason: 'disabled' });
    await drain();

    expect(calls).toEqual([]);
    expect(smtpMock).not.toHaveBeenCalled();
    expect(adminConfigRow(sqlite, DELETION_ALERT_LAST_KEY)).toBeUndefined();
  });

  it('使用 AlertConfig.toEmail 而不是硬编码收件人，成功后记冷却', async () => {
    const { sqlite, db } = fresh();
    insertPendingDeletion(sqlite, 'stale', Date.now() - 25 * HOUR_MS);
    sqlite
      .prepare('INSERT INTO admin_config (key, value, version, updated_at) VALUES (?, ?, 1, ?)')
      .run('alerts', JSON.stringify({ enabled: true, complaintRateThreshold: 0.1, degradationRateThreshold: 0.3, toEmail: 'ops@example.com' }), Date.now());
    const env = envFor(db);
    invalidateConfig('alerts');
    vi.stubGlobal('fetch', async () => new Response('{}', { status: 500 }));
    smtpMock.mockResolvedValueOnce(true);
    const { ctx, drain } = fakeExecutionCtx();

    const res = await makeApp(env).request(
      '/admin/api/meta',
      { headers: { Cookie: await adminCookie() } },
      env,
      ctx,
    );
    expect(res.status).toBe(200);
    expect(((await res.json()) as { deletionAlert: { scheduled: boolean } }).deletionAlert.scheduled).toBe(true);
    await drain();

    expect(smtpMock).toHaveBeenCalledTimes(1);
    expect(smtpMock.mock.calls[0]?.[1]).toBe('ops@example.com');
    expect(adminConfigRow(sqlite, DELETION_ALERT_LAST_KEY)).toBeDefined();
  });

  it('发送失败不记冷却，下次仍会重试', async () => {
    const { sqlite, db } = fresh();
    insertPendingDeletion(sqlite, 'stale', Date.now() - 25 * HOUR_MS);
    const env = { ...envFor(db), GH_PAT: 'gh-token' } as Env;
    const calls: string[] = [];
    vi.stubGlobal('fetch', async (url: unknown) => {
      calls.push(String(url));
      return new Response('{}', { status: 500 });
    });
    const { ctx, drain } = fakeExecutionCtx();
    const app = makeApp(env);
    const headers = { Cookie: await adminCookie() };

    const first = await app.request('/admin/api/meta', { headers }, env, ctx);
    expect(((await first.json()) as { deletionAlert: { scheduled: boolean } }).deletionAlert.scheduled).toBe(true);
    await drain();
    expect(calls).toHaveLength(1);
    expect(adminConfigRow(sqlite, DELETION_ALERT_LAST_KEY)).toBeUndefined();

    const second = await app.request('/admin/api/meta', { headers }, env, ctx);
    expect(((await second.json()) as { deletionAlert: { scheduled: boolean } }).deletionAlert.scheduled).toBe(true);
    await drain();
    expect(calls).toHaveLength(2);
  });

  it('completed_at 非空的旧行不触发告警', async () => {
    const { sqlite, db } = fresh();
    insertPendingDeletion(sqlite, 'done-hash', Date.now() - 40 * HOUR_MS, {
      state: 'complete',
      completedAt: Date.now() - 39 * HOUR_MS,
    });
    insertPendingDeletion(sqlite, 'done-early', Date.now() - 35 * HOUR_MS, { completedAt: Date.now() - 5 * HOUR_MS });
    const env = { ...envFor(db), GH_PAT: 'gh-token' } as Env;
    const fetchMock = vi.fn(async () => new Response('{}', { status: 201 }));
    vi.stubGlobal('fetch', fetchMock);
    const { ctx, drain } = fakeExecutionCtx();

    const res = await makeApp(env).request(
      '/admin/api/meta',
      { headers: { Cookie: await adminCookie() } },
      env,
      ctx,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      pendingDeletions: { open: number; oldestAgeMs: number | null; olderThan24h: number };
      deletionAlert: { scheduled: boolean; reason: string };
    };
    expect(body.pendingDeletions).toMatchObject({ open: 0, oldestAgeMs: null, olderThan24h: 0 });
    expect(body.deletionAlert).toEqual({ scheduled: false, reason: 'none' });
    await drain();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('未绑定 DB：503 d1 not bound', async () => {
    const env = envFor(undefined);
    const res = await makeApp(env).request(
      '/admin/api/meta',
      { headers: { Cookie: await adminCookie() } },
      env,
    );
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ detail: 'd1 not bound' });
  });

  it('已绑定 DB 但缺 0001 表：503 schema not ready', async () => {
    const sqlite = new DatabaseSync(':memory:');
    openDbs.push(sqlite);
    sqlite.exec(MIGRATIONS[0] ?? '');
    const db = new SqliteD1(sqlite) as unknown as MetaD1;
    const env = envFor(db);

    const res = await makeApp(env).request(
      '/admin/api/meta',
      { headers: { Cookie: await adminCookie() } },
      env,
    );
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ detail: 'd1 schema not ready' });
  });

  it('未配置 jnify-data 时配置与会话仍可用（配置在 D1 admin_config）', async () => {
    const { db } = fresh();
    const env = envFor(db);
    const app = makeApp(env);

    const llm = await app.request(
      '/admin/api/config/llm',
      { headers: { Cookie: await adminCookie() } },
      env,
    );
    expect(llm.status).toBe(200);
    expect(await llm.json()).toEqual({
      providers: [],
      order: [],
      timeoutMs: 30000,
      maxToolIterations: 6,
    });

    const session = await app.request(
      '/admin/api/session',
      { headers: { Cookie: await adminCookie() } },
      env,
    );
    expect(session.status).toBe(200);
    expect(await session.json()).toEqual({ authenticated: true, username: 'admin' });
  });

  it('配置写入 D1 admin_config，不再访问 jnify-data', async () => {
    const { db, sqlite } = fresh();
    const env = envFor(db);
    const calls: string[] = [];
    vi.stubGlobal('fetch', async (url: unknown) => {
      calls.push(String(url));
      return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } });
    });

    const body = { providers: [], order: [], timeoutMs: 1000, maxToolIterations: 2 };
    const put = await makeApp(env).request(
      '/admin/api/config/llm',
      {
        method: 'PUT',
        headers: { Cookie: await adminCookie(), 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
      env,
    );
    expect(put.status).toBe(200);
    expect(calls).toEqual([]);

    const row = sqlite
      .prepare("SELECT value FROM admin_config WHERE key = 'llm'")
      .get() as { value: string };
    expect(JSON.parse(row.value)).toEqual(body);

    const res = await makeApp(env).request(
      '/admin/api/config/llm',
      { headers: { Cookie: await adminCookie() } },
      env,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(body);
  });
});

describe('配置迁移与 schema 失败关闭', () => {
  const envFor = (db: MetaD1 | undefined): Env =>
    ({ DB: db, SESSION_SECRET: 'test-secret', APP_ENV: 'test' }) as unknown as Env;

  const legacyRows = [
    {
      key: 'llm',
      value: { providers: [{ id: 'openai', models: ['gpt-4o-mini'] }], order: ['openai/gpt-4o-mini'], timeoutMs: 12000, maxToolIterations: 4 },
      version: 3,
    },
    {
      key: 'alerts',
      value: { enabled: true, complaintRateThreshold: 0.02, degradationRateThreshold: 0.2, toEmail: 'ops@example.com' },
      version: 2,
    },
    {
      key: 'agent_docs',
      value: [{ id: 'doc-1', name: 'identity', kind: 'identity', content: '你是 Jennifer', enabled: true, sort_order: 10, version: 1, updated_at: '2026-01-01T00:00:00.000Z' }],
      version: 1,
    },
  ];

  const legacyEnv = (db: MetaD1): Env =>
    ({
      ...envFor(db),
      JNIFY_DATA_URL: 'https://data.example',
      JNIFY_DATA_KEY: 'k',
      SESSION_SECRET: 'test-secret',
    }) as unknown as Env;

  it('0001 缺失时 config/docs 路由返回 503 d1 schema not ready', async () => {
    const sqlite = new DatabaseSync(':memory:');
    openDbs.push(sqlite);
    sqlite.exec(MIGRATIONS[0] ?? '');
    const env = envFor(new SqliteD1(sqlite) as unknown as MetaD1);
    const app = makeApp(env);
    const headers = { Cookie: await adminCookie(), 'Content-Type': 'application/json' };

    for (const [method, path, body] of [
      ['GET', '/admin/api/config/llm', undefined],
      ['PUT', '/admin/api/config/alerts', '{}'],
      ['GET', '/admin/api/docs', undefined],
      ['POST', '/admin/api/docs', JSON.stringify({ name: 'x', content: 'y' })],
    ] as const) {
      const res = await app.request(path, { method, headers, body }, env);
      expect(res.status, `${method} ${path}`).toBe(503);
      expect(await res.json()).toEqual({ detail: 'd1 schema not ready' });
    }
  });

  it('backfill 支持 dry_run、写入 D1 admin_config、重复执行幂等，updated_at 为整数毫秒', async () => {
    const { db, sqlite } = fresh();
    const env = legacyEnv(db);
    const legacyCalls: string[] = [];
    vi.stubGlobal('fetch', async (url: unknown) => {
      legacyCalls.push(String(url));
      return new Response(JSON.stringify(legacyRows), { headers: { 'Content-Type': 'application/json' } });
    });
    const headers = { Cookie: await adminCookie(), 'Content-Type': 'application/json' };

    const dry = await makeApp(env).request(
      '/admin/api/config/backfill',
      { method: 'POST', headers, body: JSON.stringify({ dry_run: true }) },
      env,
    );
    expect(dry.status).toBe(200);
    const dryBody = (await dry.json()) as {
      dry_run: boolean;
      imported: { key: string; action: string }[];
      skipped: unknown[];
      missing: string[];
    };
    expect(dryBody.dry_run).toBe(true);
    expect(dryBody.imported.map((row) => row.key).sort()).toEqual(['agent_docs', 'alerts', 'llm']);
    expect(dryBody.imported.every((row) => row.action === 'would_write')).toBe(true);
    expect(dryBody.skipped).toEqual([]);
    expect(dryBody.missing).toEqual([]);
    expect(count(sqlite, 'admin_config')).toBe(0);
    expect(legacyCalls[0]).toContain('/rest/v1/system_config');
    expect(legacyCalls[0]).toContain('in.%28llm%2Calerts%2Cagent_docs%29');

    const write = await makeApp(env).request(
      '/admin/api/config/backfill',
      { method: 'POST', headers, body: JSON.stringify({}) },
      env,
    );
    expect(write.status).toBe(200);
    const writeBody = (await write.json()) as { imported: { key: string; version: number; action: string }[] };
    expect(writeBody.imported.map((row) => row.key).sort()).toEqual(['agent_docs', 'alerts', 'llm']);
    expect(writeBody.imported.every((row) => row.action === 'written' && row.version === 1)).toBe(true);
    expect(count(sqlite, 'admin_config')).toBe(3);

    const llm = adminConfigRow(sqlite, 'llm');
    expect(JSON.parse(String(llm?.value))).toEqual(legacyRows[0]?.value);
    expect(Number.isInteger(llm?.updated_at)).toBe(true);
    expect(Number(llm?.updated_at)).toBeGreaterThan(Date.now() - 60_000);

    const again = await makeApp(env).request(
      '/admin/api/config/backfill',
      { method: 'POST', headers, body: JSON.stringify({}) },
      env,
    );
    const againBody = (await again.json()) as { imported: unknown[]; skipped: { key: string }[] };
    expect(againBody.imported).toEqual([]);
    expect(againBody.skipped.map((row) => row.key).sort()).toEqual(['agent_docs', 'alerts', 'llm']);
    expect(adminConfigRow(sqlite, 'llm')?.version).toBe(1);
  });

  it('backfill 后 agent-docs 缓存失效，立即读到导入的文档', async () => {
    const { db } = fresh();
    const env = legacyEnv(db);
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify(legacyRows), {
      headers: { 'Content-Type': 'application/json' },
    }));
    invalidateAgentDocs();
    invalidateConfig('agent_docs');
    expect(await listAgentDocs(db)).toEqual([]);

    const res = await makeApp(env).request(
      '/admin/api/config/backfill',
      {
        method: 'POST',
        headers: { Cookie: await adminCookie(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ keys: ['agent_docs'] }),
      },
      env,
    );
    expect(res.status).toBe(200);
    const docs = await listAgentDocs(db);
    expect(docs.map((doc) => doc.name)).toEqual(['identity']);
  });

  it('admin_config 为空但配置了 JNIFY_DATA_*：/api/meta 标记 needs_backfill 并告警', async () => {
    const { db } = fresh();
    const env = legacyEnv(db);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const res = await makeApp(env).request(
        '/admin/api/meta',
        { headers: { Cookie: await adminCookie() } },
        env,
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        configBackfill: {
          legacy_source_configured: boolean;
          admin_config_rows: number;
          missing_keys: string[];
          needs_backfill: boolean;
        };
      };
      expect(body.configBackfill).toEqual({
        legacy_source_configured: true,
        admin_config_rows: 0,
        missing_keys: ['llm', 'alerts', 'agent_docs'],
        needs_backfill: true,
      });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('/admin/api/config/backfill'));
    } finally {
      warn.mockRestore();
    }
  });
});

describe('账号删除事件写入 D1 账号状态', () => {
  let server: Server;
  let issuer: string;
  let eventKey: CryptoKey;

  beforeAll(async () => {
    const keys = await generateKeyPair('ES256');
    eventKey = keys.privateKey;
    const jwks = JSON.stringify({
      keys: [{ ...(await exportJWK(keys.publicKey)), kid: 'event', alg: 'ES256', use: 'sig' }],
    });
    server = createServer((req, res) => {
      if (req.url === '/security-events/jwks.json') {
        res.setHeader('Content-Type', 'application/json');
        res.end(jwks);
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  it('事件处理器在持久 batch 之后调用 markDeleted，admin 汇总反映删除', async () => {
    const { db } = fresh();
    const env = {
      CAUSALLY_ISSUER: issuer,
      CAUSALLY_CLIENT_IDS: 'jellit-app',
      DB: db,
      DELETION_CONSUMER_READY: '1',
      APP_ENV: 'test',
      SESSION_SECRET: 'test-secret',
    } as unknown as Env;
    const sub = 'event-deleted-user';
    const event = await new SignJWT({
      jti: 'jti-event-1',
      events: { [ACCOUNT_PURGED]: { subject: { subject_type: 'iss-sub', iss: issuer, sub } } },
    })
      .setProtectedHeader({ alg: 'ES256', typ: 'secevent+jwt', kid: 'event' })
      .setIssuer(`${issuer}/`)
      .setAudience('jellit-app')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(eventKey);

    const posted = await makeApp(env).request(
      '/api/auth/events',
      { method: 'POST', headers: { 'Content-Type': 'application/secevent+jwt' }, body: event },
      env,
    );
    expect(posted.status).toBe(202);
    expect(await isDeleted(db, sub)).toBe(true);

    const meta = await makeApp(env).request(
      '/admin/api/meta',
      { headers: { Cookie: await adminCookie() } },
      env,
    );
    expect(meta.status).toBe(200);
    const body = (await meta.json()) as {
      accounts: { active: number; deleted: number };
      pendingDeletions: { total: number; byState: Record<string, number> };
    };
    expect(body.accounts).toEqual({ active: 0, deleted: 1 });
    expect(body.pendingDeletions.total).toBe(1);
    expect(body.pendingDeletions.byState).toEqual({ pending: 1 });
  });
});
