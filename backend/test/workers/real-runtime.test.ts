// 真实 Workers 运行时测试（workerd + Miniflare）：
// - 真实 UserHub DO：ctx.storage.sql / transactionSync / initSchema；
// - 真实 D1：migrations 0000+0001+0002、deleted_subs 410、admin_config、usage_log 复合唯一索引；
// - 真实 R2：上传/读取/跨 sub 404/导出/删除枚举与硬删索引；
// - 真实 makeApp：Host/CORS/CausallyID 中间件 + 两个不同 sub 的 DO 隔离。
// 运行：npx vitest run --config vitest.workers.config.ts
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { makeApp } from '../../src/app';
import type { Env } from '../../src/config';
import { subHash } from '../../src/lib/causally';
import { createSessionToken } from '../../src/lib/admin-auth';
import { getConfig, invalidateConfig, putConfig } from '../../src/lib/config-store';
import { objectKeyFor, type R2BucketLike } from '../../src/storage/r2';
import { consumePendingDeletions } from '../../src/services/deletion-consumer';
import { scheduled } from '../../src/index';
import { dumpIsEmpty } from '../../src/do/dump';

const ORIGIN = 'https://jellit.plutokeating.beer';
const HOST = 'jellit.plutokeating.beer';
const ISSUER = 'https://causally.test';
const CLIENT_IDS = 'jellit-app,jellit-web';

// cloudflare:test 的 env 不携带本项目的 Env 类型；真实运行时这几个绑定一定存在。
type RealBindings = Omit<Env, 'DB' | 'USER_HUB' | 'JELLIT_OBJECTS'> & {
  DB: D1Database;
  USER_HUB: DurableObjectNamespace;
  JELLIT_OBJECTS: R2Bucket;
};

const bindings = env as unknown as RealBindings;

let privateKey: CryptoKey;
let jwks: string;
let app: ReturnType<typeof makeApp>;
let testEnv: Env;

function bindingEnv(extra: Partial<Env> = {}): Env {
  return {
    ...bindings,
    CAUSALLY_ISSUER: ISSUER,
    CAUSALLY_CLIENT_IDS: CLIENT_IDS,
    APP_ENV: 'production',
    ALLOWED_HOSTS: HOST,
    CORS_ORIGINS: ORIGIN,
    SESSION_SECRET: 'test-secret',
    ...extra,
  };
}

async function tokenFor(
  sub: string,
  scopes: string[] = ['jellit.items.read', 'jellit.items.write'],
  clientId = 'jellit-app',
): Promise<string> {
  return new SignJWT({
    sub,
    client_id: clientId,
    scp: scopes,
  })
    .setProtectedHeader({ alg: 'RS256', kid: 'test' })
    .setIssuer(`${ISSUER}/`)
    .setIssuedAt()
    .setExpirationTime('1h')
    .sign(privateKey);
}

function callWith(
  application: ReturnType<typeof makeApp>,
  environment: Env,
  token: string,
  path: string,
  init: RequestInit = {},
) {
  return application.request(
    `${ORIGIN}${path}`,
    {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        ...init.headers,
      },
    },
    environment,
  );
}

const call = (token: string, path: string, init: RequestInit = {}) => callWith(app, testEnv, token, path, init);

let counter = 0;
const uniqueSub = (label: string) => `${label}-${testEnv.APP_ENV}-${Date.now()}-${counter++}`;

/** 只在 delete 上设置闸门，用来把“删除进行中”的窗口放大到可断言。 */
class GatedR2 implements R2BucketLike {
  private releaseDelete!: () => void;
  private markStarted!: () => void;
  readonly deleteStarted: Promise<void>;
  readonly deleteGate: Promise<void>;

  constructor(private readonly inner: R2Bucket) {
    this.deleteStarted = new Promise((resolve) => {
      this.markStarted = resolve;
    });
    this.deleteGate = new Promise((resolve) => {
      this.releaseDelete = resolve;
    });
  }

  async put(key: string, value: Uint8Array | ArrayBuffer, options?: { httpMetadata?: { contentType?: string } }) {
    return this.inner.put(key, value, options);
  }

  async get(key: string) {
    return this.inner.get(key);
  }

  async delete(key: string | string[]): Promise<void> {
    this.markStarted();
    await this.deleteGate;
    await this.inner.delete(key);
  }

  release(): void {
    this.releaseDelete();
  }
}

beforeAll(async () => {
  const pair = await generateKeyPair('RS256');
  privateKey = pair.privateKey;
  jwks = JSON.stringify({
    keys: [{ ...(await exportJWK(pair.publicKey)), kid: 'test', alg: 'RS256', use: 'sig' }],
  });

  // 只拦 CausallyID 的发现文档与 JWKS；其余外呼直接失败，避免测试偷偷联网。
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === `${ISSUER}/.well-known/openid-configuration`) {
      return new Response(
        JSON.stringify({ issuer: `${ISSUER}/`, jwks_uri: `${ISSUER}/.well-known/jwks.json` }),
        { headers: { 'content-type': 'application/json' } },
      );
    }
    if (url === `${ISSUER}/.well-known/jwks.json`) {
      return new Response(jwks, { headers: { 'content-type': 'application/json' } });
    }
    throw new Error(`unexpected outbound fetch: ${url}`);
  });

  testEnv = bindingEnv();
  app = makeApp(testEnv);
});

afterEach(() => {
  invalidateConfig('llm');
  invalidateConfig('alerts');
  invalidateConfig('agent_docs');
});

async function activeConfigRow(key: string): Promise<{ value: string; version: number; updated_at: number } | null> {
  return bindings.DB.prepare('SELECT value, version, updated_at FROM admin_config WHERE key = ?').bind(key).first();
}

describe('真实 D1（migrations 0000+0001+0002）', () => {
  it('三份迁移都已应用，deleted_subs 与 admin_config 可查', async () => {
    const tables = await bindings.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all<{ name: string }>();
    const names = tables.results.map((row) => row.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'deleted_subs',
        'pending_deletions',
        'accounts',
        'devices',
        'due_windows',
        'object_index',
        'usage_log',
        'admin_config',
        'account_deletion_barriers',
      ]),
    );
    const applied = await bindings.DB.prepare('SELECT name FROM d1_migrations ORDER BY id').all<{ name: string }>();
    expect(applied.results.map((row) => row.name)).toEqual([
      '0000_account_deletion.sql',
      '0001_meta.sql',
      '0002_usage_log_scoped_event.sql',
      '0003_account_deletion_barriers.sql',
      '0004_account_deletion_barrier_tokens.sql',
      '0005_deletion_receipts.sql',
    ]);
  });

  it('deleted_subs 墓碑让真实 bearer token 得到 410', async () => {
    const sub = uniqueSub('tombstone');
    const hash = await subHash(sub);
    await bindings.DB.prepare('INSERT INTO deleted_subs (sub_hash, deleted_at) VALUES (?, ?)').bind(hash, Date.now()).run();
    try {
      const res = await call(await tokenFor(sub), '/v1/now');
      expect(res.status).toBe(410);
      expect(await res.json()).toEqual({ detail: 'account deleted' });
    } finally {
      await bindings.DB.prepare('DELETE FROM deleted_subs WHERE sub_hash = ?').bind(hash).run();
    }
  });

  it('usage_log.event_id 按账号唯一：A 两次只记一次，B 同 id 可写，任意文本 422', async () => {
    const a = uniqueSub('usage-a');
    const b = uniqueSub('usage-b');
    const eventId = crypto.randomUUID();

    for (let i = 0; i < 2; i += 1) {
      const ok = await call(await tokenFor(a), '/v1/metrics/events', {
        method: 'POST',
        body: JSON.stringify({ event_type: 'capture', event_id: eventId }),
      });
      expect(ok.status).toBe(200);
    }
    const other = await call(await tokenFor(b), '/v1/metrics/events', {
      method: 'POST',
      body: JSON.stringify({ event_type: 'capture', event_id: eventId }),
    });
    expect(other.status).toBe(200);

    const rows = await bindings.DB.prepare('SELECT count(*) AS n FROM usage_log WHERE event_id = ?')
      .bind(eventId)
      .first<{ n: number }>();
    expect(Number(rows?.n)).toBe(2);

    const invalid = await call(await tokenFor(a), '/v1/metrics/events', {
      method: 'POST',
      body: JSON.stringify({ event_type: 'capture', event_id: 'arbitrary text' }),
    });
    expect(invalid.status).toBe(422);
    expect(await invalid.json()).toEqual({ detail: 'event_id must be a UUID or hex hash' });
  });

  it('admin_config 在真实 D1 上可读写，updated_at 是整数毫秒', async () => {
    const key = `rt_${Date.now()}`;
    const first = await putConfig(bindings.DB, key, { a: 1 });
    expect(first.version).toBe(1);
    const row = await activeConfigRow(key);
    expect(row && Number.isInteger(row.updated_at)).toBe(true);
    expect(JSON.parse(String(row?.value))).toEqual({ a: 1 });

    invalidateConfig(key);
    const read = await getConfig(bindings.DB, key, null);
    expect(read).toEqual({ value: { a: 1 }, version: 1 });

    const second = await putConfig(bindings.DB, key, { a: 2 });
    expect(second.version).toBe(2);
    expect(JSON.parse(String((await activeConfigRow(key))?.value))).toEqual({ a: 2 });
    await bindings.DB.prepare('DELETE FROM admin_config WHERE key = ?').bind(key).run();
    invalidateConfig(key);
  });

  it('admin 配置路由走真实 D1，schema 就绪时不再 503', async () => {
    const cookie = `jnify_admin=${await createSessionToken('test-secret', 'admin')}`;
    const body = { providers: [], order: [], timeoutMs: 1234, maxToolIterations: 2 };
    const put = await app.request(
      `${ORIGIN}/admin/api/config/llm`,
      { method: 'PUT', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
      testEnv,
    );
    expect(put.status).toBe(200);

    const get = await app.request(`${ORIGIN}/admin/api/config/llm`, { headers: { Cookie: cookie } }, testEnv);
    expect(get.status).toBe(200);
    expect(await get.json()).toEqual(body);

    const row = await activeConfigRow('llm');
    expect(JSON.parse(String(row?.value))).toEqual(body);
    expect(Number.isInteger(row?.updated_at)).toBe(true);
  });
});

describe('真实 UserHub Durable Object', () => {
  it('经 ctx.storage.sql / transactionSync 持久化，新 stub 仍读到同一份数据', async () => {
    const sub = uniqueSub('do-user');
    const stub = bindings.USER_HUB.get(bindings.USER_HUB.idFromName(sub)) as unknown as {
      capture(input: Record<string, unknown>): Promise<{ item: { id: string } }>;
      listItems(): Promise<{ id: string; title: string }[]>;
    };

    const captured = await stub.capture({ rawText: '真实 DO 里的事项', category: 'work' });
    expect(captured.item.id).toBeTruthy();

    const inspected = await runInDurableObject(bindings.USER_HUB.get(bindings.USER_HUB.idFromName(sub)), async (_instance, state) => {
      expect(typeof state.storage.transactionSync).toBe('function');
      const tables = state.storage.sql
        .exec("SELECT name FROM sqlite_master WHERE type = 'table'")
        .toArray()
        .map((row) => String((row as { name: unknown }).name));
      const count = state.storage.sql.exec('SELECT count(*) AS n FROM items').toArray();
      return { tables, count };
    });
    expect(inspected.tables).toEqual(expect.arrayContaining(['items', 'behavior_events', 'meta', 'outbox']));
    expect(Number((inspected.count[0] as { n: number }).n)).toBe(1);

    const freshStub = bindings.USER_HUB.get(bindings.USER_HUB.idFromName(sub)) as unknown as {
      listItems(): Promise<{ id: string; title: string }[]>;
    };
    const rows = await freshStub.listItems();
    expect(rows.map((row) => row.title)).toEqual(['真实 DO 里的事项']);
  });

  it('两个 sub 拿到不同 DO；A 的事项不会出现在 B', async () => {
    const a = uniqueSub('isolation-a');
    const b = uniqueSub('isolation-b');
    const idA = bindings.USER_HUB.idFromName(a).toString();
    const idB = bindings.USER_HUB.idFromName(b).toString();
    expect(idA).not.toBe(idB);

    const capture = await call(await tokenFor(a), '/v1/items/capture', {
      method: 'POST',
      body: JSON.stringify({ raw_text: '只属于 A' }),
    });
    expect(capture.status).toBe(200);

    const listB = await call(await tokenFor(b), '/v1/items');
    expect(listB.status).toBe(200);
    expect(await listB.json()).toEqual([]);

    const listA = await call(await tokenFor(a), '/v1/items');
    expect(((await listA.json()) as { title: string }[]).map((row) => row.title)).toEqual(['只属于 A']);
  });

  it('DomainError 经真实 DO RPC 后仍映射为 404/409/400', async () => {
    const token = await tokenFor(uniqueSub('domain-error'));
    const captured = await call(token, '/v1/items/capture', {
      method: 'POST',
      body: JSON.stringify({ raw_text: '状态透传' }),
    });
    const itemId = ((await captured.json()) as { item: { id: string } }).item.id;

    const done = await call(token, `/v1/items/${itemId}/decision`, {
      method: 'POST',
      body: JSON.stringify({ decision: 'now' }),
    });
    expect(done.status).toBe(200);

    const conflict = await call(token, `/v1/items/${itemId}/decision`, {
      method: 'POST',
      body: JSON.stringify({ decision: 'later' }),
    });
    expect(conflict.status).toBe(409);
    expect(((await conflict.json()) as { detail: string }).detail).toMatch(/terminal/);

    const missing = await call(token, `/v1/items/missing/decision`, {
      method: 'POST',
      body: JSON.stringify({ decision: 'now' }),
    });
    expect(missing.status).toBe(404);

    // 路由层先拒绝的 422 另算；这里要的是 store 抛 BadRequestError 后经 DO RPC 映射成 400。
    const invalidDecision = await call(token, `/v1/items/${itemId}/decision`, {
      method: 'POST',
      body: JSON.stringify({ decision: 'nonsense' }),
    });
    expect(invalidDecision.status).toBe(422);

    // 路由层会过滤未知字段；用非法 due_at 让 store 抛 BadRequestError，验证 RPC 后映射 400。
    const badRequest = await call(token, '/v1/items/capture', {
      method: 'POST',
      body: JSON.stringify({ raw_text: '非法日期', due_at: 'not-a-date' }),
    });
    expect(badRequest.status).toBe(400);
    expect(((await badRequest.json()) as { detail: string }).detail).toMatch(/invalid timestamp/);
  });
});

describe('真实 R2 + 真实 D1 索引', () => {
  it('A 上传、B 的 bearer token 得到 404；导出与删除只按账号枚举', async () => {
    const a = uniqueSub('r2-a');
    const b = uniqueSub('r2-b');
    const tokenA = await tokenFor(a);
    const tokenB = await tokenFor(b);

    const profile = await call(tokenA, '/v1/me/profile', {
      method: 'PUT',
      body: JSON.stringify({ nickname: '待删除' }),
    });
    expect(profile.status).toBe(200);

    const uploadA = await call(tokenA, '/v1/attachments', {
      method: 'POST',
      body: new Uint8Array([1, 2, 3, 4]),
      headers: { 'content-type': 'text/plain' },
    });
    expect(uploadA.status).toBe(201);
    const idA = ((await uploadA.json()) as { id: string }).id;
    const keyA = await objectKeyFor(a, 'attachments', idA);
    expect(await bindings.JELLIT_OBJECTS.get(keyA)).not.toBeNull();

    const crossSub = await call(tokenB, `/v1/attachments/${idA}`);
    expect(crossSub.status).toBe(404);
    expect(await crossSub.json()).toEqual({ detail: 'not found' });

    const own = await call(tokenA, `/v1/attachments/${idA}`);
    expect(own.status).toBe(200);
    expect(new Uint8Array(await own.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4]));

    const uploadB = await call(tokenB, '/v1/attachments', {
      method: 'POST',
      body: new Uint8Array([9]),
      headers: { 'content-type': 'text/plain' },
    });
    const idB = ((await uploadB.json()) as { id: string }).id;

    const exportA = await call(tokenA, '/v1/me/export', { method: 'POST' });
    expect(exportA.status).toBe(200);
    const exportBody = (await exportA.json()) as {
      manifest: { account_sub_hash: string; object_count: number };
      objects: { key: string; kind: string }[];
    };
    expect(exportBody.manifest.account_sub_hash).toBe(await subHash(a));
    expect(exportBody.manifest.object_count).toBe(1);
    expect(exportBody.objects[0]?.key).toBe(keyA);

    const deleted = await call(tokenA, '/v1/me/data', { method: 'DELETE' });
    expect(deleted.status).toBe(200);
    const deletedBody = (await deleted.json()) as Record<string, unknown>;
    expect(deletedBody.deleted_object_keys).toBe(1);
    expect(deletedBody.deleted_object_index_rows).toBe(1);
    expect(String(deletedBody.message)).toContain('含附件');

    const afterDelete = await runInDurableObject(
      bindings.USER_HUB.get(bindings.USER_HUB.idFromName(a)),
      (_instance, state) => ({
        cursors: state.storage.sql.exec('SELECT count(*) AS n FROM behavior_cursors').toArray(),
        events: state.storage.sql.exec('SELECT count(*) AS n FROM behavior_events').toArray(),
      }),
    );
    expect(Number((afterDelete.cursors[0] as { n: number }).n)).toBe(0);
    expect(Number((afterDelete.events[0] as { n: number }).n)).toBe(0);

    expect(await bindings.JELLIT_OBJECTS.get(keyA)).toBeNull();
    const indexA = await bindings.DB.prepare('SELECT count(*) AS n FROM object_index WHERE sub_hash = ?')
      .bind(await subHash(a))
      .first<{ n: number }>();
    expect(Number(indexA?.n)).toBe(0);

    const gone = await call(tokenA, `/v1/attachments/${idA}`);
    expect(gone.status).toBe(404);

    const profileAfter = await call(tokenA, '/v1/me/profile');
    expect(((await profileAfter.json()) as { nickname: string | null }).nickname).toBeNull();

    // B 的对象不受影响。
    const stillB = await call(tokenB, `/v1/attachments/${idB}`);
    expect(stillB.status).toBe(200);
  });

  it('删除屏障：删除进行中上传 409，完成后恢复且没有孤儿 R2 对象', async () => {
    const sub = uniqueSub('race');
    const token = await tokenFor(sub);
    const gated = new GatedR2(bindings.JELLIT_OBJECTS);
    const raceEnv = bindingEnv({ JELLIT_OBJECTS: gated as unknown as R2Bucket });
    const raceApp = makeApp(raceEnv);

    const first = await callWith(raceApp, raceEnv, token, '/v1/attachments', {
      method: 'POST',
      body: new Uint8Array([1]),
      headers: { 'content-type': 'text/plain' },
    });
    expect(first.status).toBe(201);
    const firstId = ((await first.json()) as { id: string }).id;
    const firstKey = await objectKeyFor(sub, 'attachments', firstId);
    expect(await bindings.JELLIT_OBJECTS.get(firstKey)).not.toBeNull();

    const deleting = callWith(raceApp, raceEnv, token, '/v1/me/data', { method: 'DELETE' });
    await gated.deleteStarted;

    const during = await callWith(raceApp, raceEnv, token, '/v1/attachments', {
      method: 'POST',
      body: new Uint8Array([2]),
      headers: { 'content-type': 'text/plain' },
    });
    expect(during.status).toBe(409);
    expect(await during.json()).toEqual({ detail: 'account deletion in progress' });
    const indexDuring = await bindings.DB.prepare('SELECT count(*) AS n FROM object_index WHERE sub_hash = ?')
      .bind(await subHash(sub))
      .first<{ n: number }>();
    expect(Number(indexDuring?.n)).toBe(1);

    gated.release();
    const deleted = await deleting;
    expect(deleted.status).toBe(200);
    expect(await bindings.JELLIT_OBJECTS.get(firstKey)).toBeNull();
    const indexAfter = await bindings.DB.prepare('SELECT count(*) AS n FROM object_index WHERE sub_hash = ?')
      .bind(await subHash(sub))
      .first<{ n: number }>();
    expect(Number(indexAfter?.n)).toBe(0);

    const after = await callWith(raceApp, raceEnv, token, '/v1/attachments', {
      method: 'POST',
      body: new Uint8Array([3]),
      headers: { 'content-type': 'text/plain' },
    });
    expect(after.status).toBe(201);
  });
});

describe('真实 Task 7 行为路由', () => {
  it('真实 DO 上 cursor 过旧 410、游标内 200；只读 scope 足够', async () => {
    const sub = uniqueSub('rt-behavior');
    const token = await tokenFor(sub, ['jellit.behavior.read'], 'gleanit-jellit-reader');
    const stub = bindings.USER_HUB.get(bindings.USER_HUB.idFromName(sub)) as unknown as {
      capture(input: Record<string, unknown>): Promise<{ item: { id: string } }>;
    };
    for (let i = 0; i < 3; i += 1) await stub.capture({ rawText: `游标事项 ${i}` });

    await runInDurableObject(bindings.USER_HUB.get(bindings.USER_HUB.idFromName(sub)), (_instance, state) => {
      state.storage.sql.exec('UPDATE behavior_cursors SET oldest_cursor = 3 WHERE id = 1');
    });

    const tooOld = await call(token, '/v1/behavior/events?after=1');
    expect(tooOld.status).toBe(410);
    expect(await tooOld.json()).toMatchObject({ detail: expect.stringMatching(/cursor/) });

    const valid = await call(token, '/v1/behavior/events?after=2');
    expect(valid.status).toBe(200);
    expect(((await valid.json()) as { events: { cursor: number }[] }).events.map((event) => event.cursor)).toEqual([3]);
  });

  it('删除 capability 不要求访问令牌，账号 410 后仍从 D1 返回，未知 404', async () => {
    const sub = uniqueSub('rt-receipt');
    const hash = await subHash(sub);
    const now = Date.now();
    await bindings.DB.prepare(
      'INSERT OR REPLACE INTO deletion_receipts (sub_hash, deleted_at, kind, version) VALUES (?, ?, ?, ?)',
    )
      .bind(hash, now, 'account_purged', 1)
      .run();
    await bindings.DB.prepare('INSERT OR IGNORE INTO deleted_subs (sub_hash, deleted_at) VALUES (?, ?)')
      .bind(hash, now)
      .run();
    try {
      expect((await call(await tokenFor(sub), '/v1/now')).status).toBe(410);

      const res = await app.request(`${ORIGIN}/v1/behavior/deletion/${hash}`, {}, testEnv);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ deleted: true, deleted_at: now, kind: 'account_purged', version: 1, state: 'scheduled' });

      const unknown = await app.request(`${ORIGIN}/v1/behavior/deletion/${'b'.repeat(64)}`, {}, testEnv);
      expect(unknown.status).toBe(404);
    } finally {
      await bindings.DB.prepare('DELETE FROM deletion_receipts WHERE sub_hash = ?').bind(hash).run();
      await bindings.DB.prepare('DELETE FROM deleted_subs WHERE sub_hash = ?').bind(hash).run();
    }
  });
});

describe('真实 Task 8 删除消费者与备份恢复', () => {
  it('真实 D1/DO/R2：消费 pending_deletions 后回执 complete、索引与对象清空、访问 410', async () => {
    const sub = uniqueSub('rt-consumer');
    const token = await tokenFor(sub);
    const hash = await subHash(sub);
    const captured = await call(token, '/v1/items/capture', {
      method: 'POST',
      body: JSON.stringify({ raw_text: '要删除的真实事项' }),
    });
    expect(captured.status).toBe(200);
    const upload = await call(token, '/v1/attachments', {
      method: 'POST',
      body: new Uint8Array([1, 2, 3]),
      headers: { 'content-type': 'text/plain' },
    });
    expect(upload.status).toBe(201);
    const objectId = ((await upload.json()) as { id: string }).id;
    const key = await objectKeyFor(sub, 'attachments', objectId);
    const now = Date.now();
    await bindings.DB.prepare('INSERT OR IGNORE INTO deleted_subs (sub_hash, deleted_at) VALUES (?, ?)').bind(hash, now).run();
    await bindings.DB.prepare(
      "INSERT INTO pending_deletions (sub_hash, sub, jti, state, created_at) VALUES (?, ?, 'rt-jti', 'pending', ?)",
    )
      .bind(hash, sub, now)
      .run();
    await bindings.DB.prepare(
      "INSERT INTO deletion_receipts (sub_hash, deleted_at, kind, version, state) VALUES (?, ?, 'account_purged', 1, 'scheduled')",
    )
      .bind(hash, now)
      .run();

    const out = await consumePendingDeletions(testEnv);
    expect(out).toMatchObject({ consumed: 1, failed: 0 });

    const stub = bindings.USER_HUB.get(bindings.USER_HUB.idFromName(sub)) as unknown as {
      exportDump(): Promise<Parameters<typeof dumpIsEmpty>[0]>;
    };
    expect(dumpIsEmpty(await stub.exportDump())).toBe(true);
    const pending = await bindings.DB.prepare('SELECT count(*) AS n FROM pending_deletions WHERE sub_hash = ?')
      .bind(hash)
      .first<{ n: number }>();
    expect(Number(pending?.n)).toBe(0);
    const receipt = await bindings.DB.prepare('SELECT state FROM deletion_receipts WHERE sub_hash = ?')
      .bind(hash)
      .first<{ state: string }>();
    expect(receipt?.state).toBe('complete');
    const index = await bindings.DB.prepare('SELECT count(*) AS n FROM object_index WHERE sub_hash = ?')
      .bind(hash)
      .first<{ n: number }>();
    expect(Number(index?.n)).toBe(0);
    expect(await bindings.JELLIT_OBJECTS.get(key)).toBeNull();
    expect((await call(token, '/v1/now')).status).toBe(410);
  });

  it('scheduled handler 自动消费 pending，回执 complete，accounts 标记 deleted', async () => {
    const sub = uniqueSub('rt-scheduled');
    const token = await tokenFor(sub);
    const hash = await subHash(sub);
    await call(token, '/v1/items/capture', { method: 'POST', body: JSON.stringify({ raw_text: '自动删除' }) });
    const now = Date.now();
    await bindings.DB.prepare('INSERT OR IGNORE INTO deleted_subs (sub_hash, deleted_at) VALUES (?, ?)').bind(hash, now).run();
    await bindings.DB.prepare(
      "INSERT INTO pending_deletions (sub_hash, sub, jti, state, created_at) VALUES (?, ?, 'sched-jti', 'pending', ?)",
    )
      .bind(hash, sub, now)
      .run();
    await bindings.DB.prepare(
      "INSERT INTO deletion_receipts (sub_hash, deleted_at, kind, version, state) VALUES (?, ?, 'account_purged', 1, 'scheduled')",
    )
      .bind(hash, now)
      .run();

    await scheduled({} as ScheduledController, testEnv);

    const pending = await bindings.DB.prepare('SELECT count(*) AS n FROM pending_deletions WHERE sub_hash = ?')
      .bind(hash)
      .first<{ n: number }>();
    expect(Number(pending?.n)).toBe(0);
    const receipt = await bindings.DB.prepare('SELECT state FROM deletion_receipts WHERE sub_hash = ?')
      .bind(hash)
      .first<{ state: string }>();
    expect(receipt?.state).toBe('complete');
    const account = await bindings.DB.prepare('SELECT status FROM accounts WHERE sub_hash = ?')
      .bind(hash)
      .first<{ status: string }>();
    expect(account?.status).toBe('deleted');
    expect((await call(token, '/v1/now')).status).toBe(410);
  });

  it('真实 DO：exportDump/importDump 保留事项与 behavior cursor', async () => {
    const source = uniqueSub('rt-dump-source');
    const target = uniqueSub('rt-dump-target');
    const sourceToken = await tokenFor(source);
    const targetToken = await tokenFor(target, ['jellit.items.read']);
    const targetBehaviorToken = await tokenFor(target, ['jellit.behavior.read'], 'gleanit-jellit-reader');
    const captured = await call(sourceToken, '/v1/items/capture', {
      method: 'POST',
      body: JSON.stringify({ raw_text: '备份事项', title: '备份标题' }),
    });
    expect(captured.status).toBe(200);
    const sourceStub = bindings.USER_HUB.get(bindings.USER_HUB.idFromName(source)) as unknown as {
      exportDump(): Promise<unknown>;
    };
    const dump = await sourceStub.exportDump();
    const targetStub = bindings.USER_HUB.get(bindings.USER_HUB.idFromName(target)) as unknown as {
      importDump(dump: unknown): Promise<{ rows: number }>;
    };
    const imported = await targetStub.importDump(dump);
    expect(imported.rows).toBeGreaterThan(0);

    const list = await call(targetToken, '/v1/items');
    expect(((await list.json()) as { title: string }[]).map((row) => row.title)).toEqual(['备份事项']);
    const snapshot = await call(targetBehaviorToken, '/v1/behavior/snapshot');
    expect(snapshot.status).toBe(200);
    expect(((await snapshot.json()) as { generation: number }).generation).toBeGreaterThan(0);
  });

  it('fresh DO 有 D1 删除账本时拒绝 importDump，不复活内容', async () => {
    const source = uniqueSub('rt-ledger-source');
    const target = uniqueSub('rt-ledger-target');
    await call(await tokenFor(source), '/v1/items/capture', {
      method: 'POST',
      body: JSON.stringify({ raw_text: '不应复活' }),
    });
    const sourceStub = bindings.USER_HUB.get(bindings.USER_HUB.idFromName(source)) as unknown as {
      exportDump(): Promise<unknown>;
    };
    const dump = await sourceStub.exportDump();
    const hash = await subHash(target);
    await bindings.DB.prepare('INSERT OR IGNORE INTO deleted_subs (sub_hash, deleted_at) VALUES (?, ?)')
      .bind(hash, Date.now())
      .run();
    try {
      const targetStub = bindings.USER_HUB.get(bindings.USER_HUB.idFromName(target)) as unknown as {
        importDump(dump: unknown): Promise<unknown>;
      };
      let restoreError: unknown;
      try {
        await targetStub.importDump(dump);
      } catch (err) {
        restoreError = err;
      }
      expect(restoreError).toBeInstanceOf(Error);
      expect((restoreError as Error).message).toMatch(/deleted/);
      const count = await runInDurableObject(
        bindings.USER_HUB.get(bindings.USER_HUB.idFromName(target)),
        (_instance, state) => state.storage.sql.exec('SELECT count(*) AS n FROM items').toArray(),
      );
      expect(Number((count[0] as { n: number }).n)).toBe(0);
    } finally {
      await bindings.DB.prepare('DELETE FROM deleted_subs WHERE sub_hash = ?').bind(hash).run();
    }
  });
  it('管理员 restore 对已删除账号返回 410，而不是 400', async () => {
    const source = uniqueSub('rt-admin-source');
    const target = uniqueSub('rt-admin-target');
    await call(await tokenFor(source), '/v1/items/capture', {
      method: 'POST',
      body: JSON.stringify({ raw_text: '管理员恢复' }),
    });
    const sourceStub = bindings.USER_HUB.get(bindings.USER_HUB.idFromName(source)) as unknown as {
      exportDump(): Promise<unknown>;
    };
    const dump = await sourceStub.exportDump();
    const hash = await subHash(target);
    await bindings.DB.prepare('INSERT OR IGNORE INTO deleted_subs (sub_hash, deleted_at) VALUES (?, ?)')
      .bind(hash, Date.now())
      .run();
    try {
      const cookie = `jnify_admin=${await createSessionToken('test-secret', 'admin')}`;
      const res = await app.request(
        `${ORIGIN}/admin/api/accounts/${encodeURIComponent(target)}/restore`,
        {
          method: 'POST',
          headers: { Cookie: cookie, 'Content-Type': 'application/json' },
          body: JSON.stringify(dump),
        },
        testEnv,
      );
      expect(res.status).toBe(410);
    } finally {
      await bindings.DB.prepare('DELETE FROM deleted_subs WHERE sub_hash = ?').bind(hash).run();
    }
  });
});

describe('真实 makeApp：Host / CORS / 挂载', () => {
  it('未列入 ALLOWED_HOSTS 的 Host 403；允许来源带 CORS 头', async () => {
    const token = await tokenFor(uniqueSub('host-cors'));
    const denied = await app.request(
      'https://evil.example/v1/items',
      { headers: { Authorization: `Bearer ${token}` } },
      testEnv,
    );
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({ detail: 'host not allowed' });

    const preflight = await app.request(
      `${ORIGIN}/v1/items`,
      {
        method: 'OPTIONS',
        headers: {
          Origin: ORIGIN,
          'Access-Control-Request-Method': 'GET',
          'Access-Control-Request-Headers': 'authorization',
        },
      },
      testEnv,
    );
    expect(preflight.headers.get('access-control-allow-origin')).toBe(ORIGIN);

    const badOrigin = await app.request(
      `${ORIGIN}/v1/items`,
      {
        method: 'OPTIONS',
        headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'GET' },
      },
      testEnv,
    );
    expect(badOrigin.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('SELF 入口把真实 env 绑定传进 makeApp（不是 process.env）', async () => {
    const sub = uniqueSub('self-entry');
    const token = await tokenFor(sub);
    const res = await SELF.fetch(`${ORIGIN}/v1/me/profile`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { account_id: string }).account_id).toBe(await subHash(sub));
  });

  it('/v1/me/profile 与 /v1/me/export 同时挂载、互不覆盖；profile 不返回原始 sub', async () => {
    const sub = uniqueSub('mount');
    const token = await tokenFor(sub);
    const profile = await call(token, '/v1/me/profile');
    expect(profile.status).toBe(200);
    const body = (await profile.json()) as Record<string, unknown>;
    expect(body.account_id).toBe(await subHash(sub));
    expect(body).not.toHaveProperty('id');
    expect(JSON.stringify(body)).not.toContain(sub);

    const exported = await call(token, '/v1/me/export', { method: 'POST' });
    expect(exported.status).toBe(200);
    expect(((await exported.json()) as { manifest: { account_sub_hash: string } }).manifest.account_sub_hash).toBe(
      await subHash(sub),
    );
  });
});
