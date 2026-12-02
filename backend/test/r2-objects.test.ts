// Task 4：R2 附件、导出与删除枚举。
// 用 node:sqlite 跑真实迁移，用内存 R2 门面记录对象；重点验证：
// 跨 sub 不可读、键不可枚举、导出完整且不含已删正文、删除只按 D1 索引枚举（绝不 bucket.list 猜前缀）、
// 键里没有正文/原始 sub、以及绑定缺失时失败关闭。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { Hono } from 'hono';
import { DatabaseSync } from 'node:sqlite';
import type { AppEnv } from '../src/app';
import type { Env } from '../src/config';
import { subHash } from '../src/lib/causally';
import { attachments } from '../src/routes/attachments';
import { accountExport } from '../src/routes/export';
import {
  deleteAccountObjects,
  deleteObject,
  exportAccount,
  getAttachment,
  listPrefix,
  MAX_ATTACHMENT_BYTES,
  objectKeyFor,
  putAttachment,
  StorageError,
  type R2BucketLike,
} from '../src/storage/r2';

const MIGRATIONS = [
  '0000_account_deletion.sql',
  '0001_meta.sql',
  '0002_usage_log_scoped_event.sql',
  '0003_account_deletion_barriers.sql',
  '0004_account_deletion_barrier_tokens.sql',
  '0005_deletion_receipts.sql',
].map((name) => readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8'));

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

/** 内存 R2 门面：list() 主动失败，用来证明删除/导出都没有按前缀猜对象。 */
class FakeBucket implements R2BucketLike {
  readonly objects = new Map<string, { body: Uint8Array; contentType: string }>();
  listCalls = 0;

  async put(
    key: string,
    value: Uint8Array | ArrayBuffer,
    options?: { httpMetadata?: { contentType?: string } },
  ): Promise<unknown> {
    const bytes = value instanceof Uint8Array ? new Uint8Array(value) : new Uint8Array(value);
    this.objects.set(key, { body: bytes, contentType: options?.httpMetadata?.contentType ?? 'application/octet-stream' });
    return {};
  }

  async get(key: string) {
    const stored = this.objects.get(key);
    if (!stored) return null;
    return {
      size: stored.body.byteLength,
      httpMetadata: { contentType: stored.contentType },
      arrayBuffer: async () => stored.body.slice().buffer as ArrayBuffer,
    };
  }

  async delete(key: string | string[]): Promise<void> {
    for (const item of Array.isArray(key) ? key : [key]) this.objects.delete(item);
  }

  async list(): Promise<never> {
    this.listCalls += 1;
    throw new Error('bucket.list must not be used: deletion/export enumerate D1 object_index');
  }

  seed(key: string, text: string, contentType = 'text/plain'): void {
    this.objects.set(key, { body: new TextEncoder().encode(text), contentType });
  }
}

const openDbs: DatabaseSync[] = [];
afterEach(() => {
  for (const db of openDbs.splice(0)) db.close();
  vi.restoreAllMocks();
});

function fresh(): { sqlite: DatabaseSync; db: MetaD1 } {
  const sqlite = new DatabaseSync(':memory:');
  openDbs.push(sqlite);
  for (const migration of MIGRATIONS) sqlite.exec(migration);
  return { sqlite, db: new SqliteD1(sqlite) as unknown as MetaD1 };
}

function envFor(db: MetaD1 | undefined, bucket: FakeBucket | undefined): Env {
  return { DB: db, JELLIT_OBJECTS: bucket, APP_ENV: 'test' } as unknown as Env;
}

/** 单测里用 x-test-sub 模拟 Task 1 的 requireAuth 已写入 userId；路由本身不解析令牌。 */
function appFor(env: Env): { request: (path: string, init?: RequestInit) => Promise<Response> | Response } {
  const app = new Hono<AppEnv>();
  app.use('/v1/*', async (c, next) => {
    c.set('userId', c.req.header('x-test-sub') ?? 'anonymous');
    await next();
  });
  app.route('/v1/attachments', attachments);
  app.route('/v1/me', accountExport);
  return { request: (path, init) => app.request(path, init, env) };
}

async function upload(
  env: Env,
  sub: string,
  text: string,
  contentType = 'text/plain',
): Promise<{ status: number; body: Record<string, unknown>; text: string }> {
  const res = await appFor(env).request('/v1/attachments', {
    method: 'POST',
    headers: { 'x-test-sub': sub, 'content-type': contentType },
    body: new TextEncoder().encode(text),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown>, text };
}

/** 用 ReadableStream 发 chunked 请求：没有 content-length，走逐块读取的上限检查。 */
function streamUpload(
  env: Env,
  sub: string,
  options: { chunks: Uint8Array[]; cancel?: () => void; close?: boolean },
): Promise<Response> | Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of options.chunks) controller.enqueue(chunk);
      if (options.close !== false) controller.close();
    },
    cancel() {
      options.cancel?.();
    },
  });
  return appFor(env).request('/v1/attachments', {
    method: 'POST',
    headers: { 'x-test-sub': sub, 'content-type': 'application/octet-stream' },
    body,
    duplex: 'half',
  } as RequestInit);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SENTINEL = 'SENTINEL-BODY-do-not-leak-42';

describe('附件上传与读取', () => {
  it('上传落 R2 与 D1 索引，GET 只回自己的对象；跨 sub 一律 404', async () => {
    const { db } = fresh();
    const bucket = new FakeBucket();
    const env = envFor(db, bucket);

    const created = await upload(env, 'alice', 'alice attachment bytes');
    expect(created.status).toBe(201);
    const id = String(created.body.id);
    expect(id).toMatch(UUID);
    expect(created.body.kind).toBe('attachments');
    expect(created.body.bytes).toBe('alice attachment bytes'.length);

    const key = await objectKeyFor('alice', 'attachments', id);
    expect(bucket.objects.has(key)).toBe(true);
    expect(await getAttachment(env, 'alice', id)).not.toBeNull();

    const own = await appFor(env).request(`/v1/attachments/${id}`, { headers: { 'x-test-sub': 'alice' } });
    expect(own.status).toBe(200);
    expect(own.headers.get('content-type')).toContain('text/plain');
    expect(own.headers.get('content-disposition')).toBe('attachment');
    expect(own.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await own.text()).toBe('alice attachment bytes');

    const cross = await appFor(env).request(`/v1/attachments/${id}`, { headers: { 'x-test-sub': 'bob' } });
    expect(cross.status).toBe(404);
    expect(await cross.json()).toEqual({ detail: 'not found' });
    expect(await getAttachment(env, 'bob', id)).toBeNull();
  });
});

describe('上传大小上限', () => {
  it('chunked 超过上限时读到超限即取消流并返回 413', async () => {
    const { db } = fresh();
    const bucket = new FakeBucket();
    const env = envFor(db, bucket);
    let cancelled = false;

    const res = await streamUpload(env, 'chunked-over', {
      chunks: [new Uint8Array(MAX_ATTACHMENT_BYTES), new Uint8Array(1)],
      cancel: () => {
        cancelled = true;
      },
      close: false,
    });

    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ detail: 'attachment too large' });
    expect(cancelled).toBe(true);
    expect(bucket.objects.size).toBe(0);
  });

  it('恰好 10 MiB 的 chunked 请求可以上传', async () => {
    const { db } = fresh();
    const bucket = new FakeBucket();
    const env = envFor(db, bucket);

    const res = await streamUpload(env, 'chunked-exact', {
      chunks: [new Uint8Array(MAX_ATTACHMENT_BYTES)],
    });

    expect(res.status).toBe(201);
    expect(((await res.json()) as { bytes: number }).bytes).toBe(MAX_ATTACHMENT_BYTES);
  });
});

describe('对象键与枚举', () => {
  it('键只有 u/<sha256(sub)>/<kind>/<contentId>：不含正文、文件名或原始 sub', async () => {
    const { sqlite, db } = fresh();
    const bucket = new FakeBucket();
    const env = envFor(db, bucket);

    const created = await upload(env, 'key-owner', SENTINEL, 'text/plain');
    const key = String((await getAttachment(env, 'key-owner', String(created.body.id)))?.key);

    expect(key).toMatch(/^u\/[0-9a-f]{64}\/attachments\/[0-9a-f-]{36}$/);
    expect(key).not.toContain('key-owner');
    expect(key).not.toContain(SENTINEL);
    expect(key).not.toContain('filename');

    // D1 只有索引与元数据，正文不会落库。
    const dump = JSON.stringify(sqlite.prepare('SELECT * FROM object_index').all());
    expect(dump).not.toContain(SENTINEL);
    expect(dump).not.toContain('key-owner');
  });

  it('短 sub 与出现在 attachments 里的 sub 也能写入索引', async () => {
    const { db } = fresh();
    const bucket = new FakeBucket();
    const env = envFor(db, bucket);

    // 这些 sub 是键前缀 'u/'、kind 'attachments' 的子串；不能用子串检查误杀。
    for (const sub of ['a', 'attachments', 'u', 'tach']) {
      const created = await upload(env, sub, `body-${sub}`);
      expect(created.status).toBe(201);
      const id = String(created.body.id);
      expect(await getAttachment(env, sub, id)).not.toBeNull();
    }
  });

  it('listPrefix 只列本 sub 的索引；越界前缀直接拒绝', async () => {
    const { db } = fresh();
    const bucket = new FakeBucket();
    const env = envFor(db, bucket);

    const alice = await upload(env, 'alice-list', 'a');
    await upload(env, 'bob-list', 'b');

    const listed = await listPrefix(env, 'alice-list');
    expect(listed.map((row) => row.key)).toEqual([await objectKeyFor('alice-list', 'attachments', String(alice.body.id))]);

    await expect(
      listPrefix(env, 'alice-list', { prefix: `u/${await subHash('bob-list')}/` }),
    ).rejects.toMatchObject({ code: 'invalid_key' });
    expect(bucket.listCalls).toBe(0);
  });

  it('非法 contentId 不能拼出越界键', async () => {
    const { db } = fresh();
    const bucket = new FakeBucket();
    const env = envFor(db, bucket);

    await expect(
      putAttachment(env, 'alice', { content: new TextEncoder().encode('x'), id: '../bob' }),
    ).rejects.toMatchObject({ code: 'invalid_id' });
    await expect(objectKeyFor('alice', '../bob', 'x')).rejects.toBeInstanceOf(StorageError);
    expect(bucket.objects.size).toBe(0);
  });
});

describe('导出', () => {
  it('导出含 manifest、DO dump 引用与完整对象清单；不含已删对象与正文', async () => {
    const { db } = fresh();
    const bucket = new FakeBucket();
    const env = envFor(db, bucket);

    const first = await upload(env, 'export-owner', SENTINEL);
    const second = await upload(env, 'export-owner', 'keep me');
    await upload(env, 'export-other', SENTINEL);

    const firstKey = await objectKeyFor('export-owner', 'attachments', String(first.body.id));
    const secondKey = await objectKeyFor('export-owner', 'attachments', String(second.body.id));
    await deleteObject(env, 'export-owner', firstKey);

    const res = await appFor(env).request('/v1/me/export', {
      method: 'POST',
      headers: { 'x-test-sub': 'export-owner' },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/json');
    const body = (await res.json()) as {
      manifest: { schema_version: number; account_sub_hash: string; object_count: number; object_bytes: number };
      do_dump: { binding: string; method: string; included: boolean };
      objects: { key: string; kind: string; bytes: number }[];
    };

    expect(body.manifest.schema_version).toBe(1);
    expect(body.manifest.account_sub_hash).toBe(await subHash('export-owner'));
    expect(body.manifest.account_sub_hash).not.toContain('export-owner');
    expect(body.manifest.object_count).toBe(1);
    expect(body.manifest.object_bytes).toBe('keep me'.length);
    expect(body.do_dump).toEqual({ binding: 'USER_HUB', method: 'exportDump', schema_version: 1, included: false });
    expect(body.objects.map((row) => row.key)).toEqual([secondKey]);
    expect(body.objects[0]?.kind).toBe('attachments');

    const text = JSON.stringify(body);
    expect(text).not.toContain(SENTINEL);
    expect(text).not.toContain(firstKey);
    expect(text).not.toContain('export-other');
    expect(text).not.toContain('<html');
    expect(text).not.toContain('<script');
  });
});

describe('删除枚举', () => {
  it('只按 D1 object_index 删；同名空间里的未索引对象不会被猜出来', async () => {
    const { sqlite, db } = fresh();
    const bucket = new FakeBucket();
    const env = envFor(db, bucket);

    const owned = await upload(env, 'delete-owner', 'indexed');
    const kept = await upload(env, 'delete-keep', 'other account');
    const prefix = `u/${await subHash('delete-owner')}/attachments`;
    const orphanKey = `${prefix}/orphan-not-indexed`;
    bucket.seed(orphanKey, 'orphan');

    const result = await deleteAccountObjects(env, 'delete-owner');
    expect(result.keys).toEqual([await objectKeyFor('delete-owner', 'attachments', String(owned.body.id))]);
    expect(result.deleted).toBe(1);
    expect(bucket.objects.has(orphanKey)).toBe(true);
    expect(bucket.objects.has(await objectKeyFor('delete-keep', 'attachments', String(kept.body.id)))).toBe(true);
    expect(bucket.listCalls).toBe(0);

    const refused = await deleteObject(env, 'delete-owner', orphanKey);
    expect(refused.deleted).toBe(false);
    expect(bucket.objects.has(orphanKey)).toBe(true);

    // 重放仍只枚举索引（含已软删行），幂等。
    const replay = await deleteAccountObjects(env, 'delete-owner');
    expect(replay.keys).toEqual(result.keys);
    expect(bucket.listCalls).toBe(0);
    const indexed = sqlite
      .prepare('SELECT object_key, deleted_at FROM object_index WHERE deleted_at IS NOT NULL')
      .all();
    expect(indexed).toEqual([{ object_key: result.keys[0], deleted_at: expect.any(Number) }]);
  });

  it('deleteObject 对其他 sub 的键与未索引键都返回同一 no-op', async () => {
    const { db } = fresh();
    const bucket = new FakeBucket();
    const env = envFor(db, bucket);
    const owned = await upload(env, 'delete-guard', 'mine');

    const foreign = await objectKeyFor('delete-guard-other', 'attachments', String(owned.body.id));
    expect(await deleteObject(env, 'delete-guard', foreign)).toEqual({ deleted: false, key: foreign });
    expect(await deleteObject(env, 'delete-guard', 'not-a-key')).toEqual({ deleted: false, key: 'not-a-key' });
    expect(await getAttachment(env, 'delete-guard', String(owned.body.id))).not.toBeNull();
  });
});

describe('上传与删除交错', () => {
  it('删除在上传首次检查后完成、post-check 前清理：上传不能返回 201', async () => {
    const { sqlite, db } = fresh();
    const bucket = new FakeBucket();
    const sub = 'interleave-sub';
    const id = 'interleave-id';
    const hash = await subHash(sub);
    const key = await objectKeyFor(sub, 'attachments', id);

    function isLiveCheck(sql: string): boolean {
      return /FROM object_index\b/.test(sql) && /deleted_at IS NULL/.test(sql);
    }

    const interleavingDb = {
      prepare(sql: string) {
        const statement = db.prepare(sql);
        if (!isLiveCheck(sql)) return statement;
        const atomic = /NOT EXISTS/.test(sql);
        return {
          bind(...args: unknown[]) {
            const bound = statement.bind(...args);
            return {
              async first<T = Record<string, unknown>>(): Promise<T | null> {
                const before = await bound.first<T>();
                // 模拟另一路删除在两次读之间完成：索引行与 R2 对象都已消失。
                sqlite
                  .prepare('DELETE FROM object_index WHERE sub_hash = ? AND object_key = ?')
                  .run(hash, String(args[1]));
                await bucket.delete(String(args[1]));
                // 旧的两次查询实现会拿到 before（已过期）；原子查询拿到删除后的 null。
                return atomic ? bound.first<T>() : before;
              },
            };
          },
        };
      },
      batch: db.batch.bind(db),
    };

    await expect(
      putAttachment(
        { DB: interleavingDb as never, JELLIT_OBJECTS: bucket },
        sub,
        { id, content: new TextEncoder().encode('interleave') },
      ),
    ).rejects.toMatchObject({ code: 'account_deleting' });
    expect(bucket.objects.has(key)).toBe(false);
  });
});

describe('补偿删除日志', () => {
  it('R2 写入后复查失败且对象回收失败时保留索引指针并返回 503 错误', async () => {
    const { sqlite, db } = fresh();
    const bucket = new FakeBucket();
    const env = envFor(db, bucket);
    const failingDb = {
      prepare(sql: string) {
        // 让“写入后原子复查”失败；预留索引行仍成功，制造 R2 已写入的路径。
        if (/FROM object_index\b/.test(sql) && /NOT EXISTS/.test(sql)) {
          throw new Error('simulated d1 read failure');
        }
        return db.prepare(sql);
      },
      batch: db.batch.bind(db),
    };
    bucket.delete = async () => {
      throw new Error('simulated r2 delete failure');
    };
    const errors: unknown[][] = [];
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args);
    });

    await expect(
      putAttachment({ DB: failingDb as never, JELLIT_OBJECTS: bucket }, 'zz-orphan', {
        content: new TextEncoder().encode('COMP-BODY'),
      }),
    ).rejects.toMatchObject({ code: 'r2_operation_failed' });

    expect(errors).toHaveLength(1);
    const logged = JSON.stringify(errors);
    expect(logged).toContain('compensation');
    expect(logged).not.toContain('zz-orphan');
    expect(logged).not.toContain('COMP-BODY');
    // 对象仍在、索引指针也必须保留，否则重试再也枚举不到它。
    expect(bucket.objects.size).toBe(1);
    const hash = await subHash('zz-orphan');
    const keys = sqlite
      .prepare('SELECT object_key FROM object_index WHERE sub_hash = ?')
      .all(hash) as { object_key: string }[];
    expect(keys).toHaveLength(1);
  });
});

describe('绑定缺失失败关闭', () => {
  it('缺 R2 绑定：上传/读取/导出都 503', async () => {
    const { db } = fresh();
    const env = envFor(db, undefined);

    const denied = await upload(env, 'no-bucket', 'x');
    expect(denied.status).toBe(503);
    expect(denied.body).toEqual({ detail: 'r2 not bound' });

    const read = await appFor(env).request('/v1/attachments/any-id', { headers: { 'x-test-sub': 'no-bucket' } });
    expect(read.status).toBe(503);
    expect(await read.json()).toEqual({ detail: 'r2 not bound' });

    const exported = await appFor(env).request('/v1/me/export', {
      method: 'POST',
      headers: { 'x-test-sub': 'no-bucket' },
    });
    expect(exported.status).toBe(503);
    expect(await exported.json()).toEqual({ detail: 'r2 not bound' });
  });

  it('缺 D1 绑定：上传/读取/导出都 503', async () => {
    const bucket = new FakeBucket();
    const env = envFor(undefined, bucket);

    const denied = await upload(env, 'no-db', 'x');
    expect(denied.status).toBe(503);
    expect(denied.body).toEqual({ detail: 'd1 not bound' });

    const read = await appFor(env).request('/v1/attachments/any-id', { headers: { 'x-test-sub': 'no-db' } });
    expect(read.status).toBe(503);
    expect(await read.json()).toEqual({ detail: 'd1 not bound' });

    const exported = await appFor(env).request('/v1/me/export', {
      method: 'POST',
      headers: { 'x-test-sub': 'no-db' },
    });
    expect(exported.status).toBe(503);
    expect(await exported.json()).toEqual({ detail: 'd1 not bound' });
  });

  it('存储函数直接调用时也抛 StorageError 而不是静默跳过', async () => {
    const { db } = fresh();
    const noBucket = envFor(db, undefined);
    const noDb = envFor(undefined, new FakeBucket());
    const bytes = new TextEncoder().encode('x');

    await expect(putAttachment(noBucket, 'sub', { content: bytes })).rejects.toMatchObject({ code: 'r2_not_bound' });
    await expect(getAttachment(noBucket, 'sub', 'id')).rejects.toMatchObject({ code: 'r2_not_bound' });
    await expect(exportAccount(noBucket, 'sub')).rejects.toMatchObject({ code: 'r2_not_bound' });
    await expect(deleteAccountObjects(noBucket, 'sub')).rejects.toMatchObject({ code: 'r2_not_bound' });

    await expect(putAttachment(noDb, 'sub', { content: bytes })).rejects.toMatchObject({ code: 'd1_not_bound' });
    await expect(getAttachment(noDb, 'sub', 'id')).rejects.toMatchObject({ code: 'd1_not_bound' });
    await expect(exportAccount(noDb, 'sub')).rejects.toMatchObject({ code: 'd1_not_bound' });
    await expect(deleteObject(noDb, 'sub', 'u/x/attachments/y')).rejects.toMatchObject({ code: 'd1_not_bound' });
  });
});
