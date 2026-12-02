// Task 5：Worker 路由只经 USER_HUB（每用户 DO）读写，不再经过旧 Node 数据服务。
// 这里用真实 CausallyID 形状的访问令牌 + 进程内 UserStore 替身，验证：
// 未鉴权 401、缺 USER_HUB 503、事项路由与 store 接线、Task 2 no-op 的 404/409 映射、
// 附件与导出路由已挂载（缺绑定时 503），以及 /v1/me 与 /v1/me/export 不冲突。
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash } from 'node:crypto';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { makeApp } from '../src/app';
import type { Env } from '../src/config';
import { subHash } from '../src/lib/causally';
import { createLocalHubBinding } from './helpers/local-hub';
import { FailingDeleteBucket, GatedBucket, MemoryBucket } from './helpers/memory-r2';
import { openMigratedD1 } from './helpers/sqlite-d1';

const CLIENT_IDS = ['jellit-app', 'jellit-web'];
const SUB = 'user-task5';

describe('Worker 路由与每用户 store', () => {
  let server: Server;
  let issuer: string;
  let signKey: CryptoKey;
  let token: string;
  let binding: ReturnType<typeof createLocalHubBinding>;
  let app: ReturnType<typeof makeApp>;
  let env: Env;

  const call = (path: string, init: RequestInit = {}) =>
    app.request(
      path,
      {
        ...init,
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          ...init.headers,
        },
      },
      env as never,
    );

  beforeAll(async () => {
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    signKey = privateKey;
    const jwks = JSON.stringify({
      keys: [{ ...(await exportJWK(publicKey)), kid: 'access', alg: 'RS256', use: 'sig' }],
    });
    server = createServer((req, res) => {
      if (req.url === '/.well-known/openid-configuration') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ issuer: `${issuer}/`, jwks_uri: `${issuer}/.well-known/jwks.json` }));
        return;
      }
      if (req.url === '/.well-known/jwks.json') {
        res.setHeader('Content-Type', 'application/json');
        res.end(jwks);
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    token = await new SignJWT({
      sub: SUB,
      client_id: 'jellit-app',
      scp: ['openid', 'jellit.items.read', 'jellit.items.write'],
    })
      .setProtectedHeader({ alg: 'RS256', kid: 'access' })
      .setIssuer(`${issuer}/`)
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(signKey);
  });

  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  beforeEach(() => {
    binding?.close();
    binding = createLocalHubBinding();
    env = {
      CAUSALLY_ISSUER: issuer,
      CAUSALLY_CLIENT_IDS: CLIENT_IDS.join(','),
      USER_HUB: binding.binding,
      APP_ENV: 'development',
    } as unknown as Env;
    app = makeApp(env);
  });

  it('未鉴权请求 401，不触达 store', async () => {
    const res = await app.request('/v1/now');
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ detail: 'unauthorized' });
  });

  it('缺 USER_HUB 绑定时已鉴权请求 503（失败关闭）', async () => {
    const noHub = { ...env, USER_HUB: undefined } as Env;
    const res = await makeApp(noHub).request(
      '/v1/items',
      { headers: { Authorization: `Bearer ${token}` } },
      noHub,
    );
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ detail: 'user hub not bound' });
  });

  it('capture -> list -> patch -> delete 全程只落每用户 store', async () => {
    const cap = await call('/v1/items/capture', {
      method: 'POST',
      body: JSON.stringify({ raw_text: '月底还信用卡', category: 'bill', due_at: '2026-12-10T00:00:00.000Z' }),
    });
    expect(cap.status).toBe(200);
    const captured = (await cap.json()) as { item: { id: string; title: string; category: string }; status: string };
    expect(captured.status).toBe('parked');
    expect(captured.item.title).toBe('月底还信用卡');

    const list = await call('/v1/items');
    expect(list.status).toBe(200);
    const rows = (await list.json()) as { id: string; title: string }[];
    expect(rows.map((r) => r.id)).toEqual([captured.item.id]);

    const patched = await call(`/v1/items/${captured.item.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ title: '还信用卡' }),
    });
    expect(patched.status).toBe(200);
    expect(((await patched.json()) as { item: { title: string } }).item.title).toBe('还信用卡');

    const deleted = await call(`/v1/items/${captured.item.id}`, { method: 'DELETE' });
    expect(deleted.status).toBe(200);
    const body = (await deleted.json()) as Record<string, unknown>;
    expect(body).toEqual({ deleted: true });
    expect(body).not.toHaveProperty('eventId');
    expect(body).not.toHaveProperty('cursor');

    expect(((await (await call('/v1/items')).json()) as unknown[])).toHaveLength(0);
  });

  it('update/delete 的 no-op 映射 404，且不返回伪造事件字段', async () => {
    const patch = await call('/v1/items/missing', {
      method: 'PATCH',
      body: JSON.stringify({ title: 'x' }),
    });
    expect(patch.status).toBe(404);
    const patchBody = (await patch.json()) as Record<string, unknown>;
    expect(patchBody).toEqual({ detail: 'item not found' });

    const del = await call('/v1/items/missing', { method: 'DELETE' });
    expect(del.status).toBe(404);
    expect(await del.json()).toEqual({ detail: 'item not found' });
  });

  it('决定：不存在 404；终止态再次决定 409（DomainError 状态码透传）', async () => {
    const missing = await call('/v1/items/missing/decision', {
      method: 'POST',
      body: JSON.stringify({ decision: 'now' }),
    });
    expect(missing.status).toBe(404);

    const cap = await call('/v1/items/capture', {
      method: 'POST',
      body: JSON.stringify({ raw_text: '完成这件事' }),
    });
    const itemId = ((await cap.json()) as { item: { id: string } }).item.id;
    const done = await call(`/v1/items/${itemId}/decision`, {
      method: 'POST',
      body: JSON.stringify({ decision: 'now' }),
    });
    expect(done.status).toBe(200);
    expect(((await done.json()) as { status: string }).status).toBe('done');

    const again = await call(`/v1/items/${itemId}/decision`, {
      method: 'POST',
      body: JSON.stringify({ decision: 'later' }),
    });
    expect(again.status).toBe(409);
    expect(((await again.json()) as { detail: string }).detail).toMatch(/terminal/);
  });

  it('cancelFromSource：来源缺失 404、终止态 409、成功 200', async () => {
    const missing = await call('/v1/items/cancel-source', {
      method: 'POST',
      body: JSON.stringify({ source: { type: 'calendar', id: 'cal-missing' } }),
    });
    expect(missing.status).toBe(404);

    const cap = await call('/v1/items/capture', {
      method: 'POST',
      body: JSON.stringify({ raw_text: '日历事项', source: { type: 'calendar', id: 'cal-1', revision: 3 } }),
    });
    const itemId = ((await cap.json()) as { item: { id: string } }).item.id;

    await call(`/v1/items/${itemId}/decision`, {
      method: 'POST',
      body: JSON.stringify({ decision: 'now' }),
    });
    const terminal = await call('/v1/items/cancel-source', {
      method: 'POST',
      body: JSON.stringify({ source: { type: 'calendar', id: 'cal-1' }, item_id: itemId }),
    });
    expect(terminal.status).toBe(409);
    expect(((await terminal.json()) as { reason: string }).reason).toBe('terminal');

    await call('/v1/items/capture', {
      method: 'POST',
      body: JSON.stringify({ raw_text: '可取消事项', source: { type: 'calendar', id: 'cal-2', revision: 1 } }),
    });
    const cancelled = await call('/v1/items/cancel-source', {
      method: 'POST',
      body: JSON.stringify({ source: { type: 'calendar', id: 'cal-2', revision: 2 } }),
    });
    expect(cancelled.status).toBe(200);
    const cancelledBody = (await cancelled.json()) as Record<string, unknown>;
    expect(cancelledBody).toEqual({ cancelled: true });
    expect(cancelledBody).not.toHaveProperty('eventId');
  });

  it('附件与导出路由已挂载：已鉴权、缺绑定 503；/v1/me/export 不与 /v1/me 冲突', async () => {
    const upload = await call('/v1/attachments', { method: 'POST', body: new Uint8Array([1, 2, 3]) });
    expect(upload.status).toBe(503);
    expect(['r2 not bound', 'd1 not bound']).toContain(((await upload.json()) as { detail: string }).detail);

    const exported = await call('/v1/me/export', { method: 'POST' });
    expect(exported.status).toBe(503);

    const profile = await call('/v1/me/profile');
    expect(profile.status).toBe(200);
    const profileBody = (await profile.json()) as Record<string, unknown>;
    expect(profileBody.account_id).toBe(await subHash(SUB));
    expect(profileBody).not.toHaveProperty('id');
  });

  it('健康检查与账号删除回调仍可达', async () => {
    expect((await app.request('/health')).status).toBe(200);
    const deletion = await app.request(
      '/api/auth/events',
      {
        method: 'POST',
        body: 'garbage',
        headers: { 'Content-Type': 'application/jwt' },
      },
      env,
    );
    // 未绑定 D1 时 fail closed，不声称已删除。
    expect(deletion.status).toBe(503);
  });

  it('usage_log.event_id 只接受 UUID/hash，同一账号内去重', async () => {
    const { sqlite, d1 } = openMigratedD1();
    env = { ...env, DB: d1 as unknown as D1Database } as Env;
    app = makeApp(env);

    const invalid = await call('/v1/metrics/events', {
      method: 'POST',
      body: JSON.stringify({ event_type: 'capture', event_id: 'arbitrary text' }),
    });
    expect(invalid.status).toBe(422);
    expect(await invalid.json()).toEqual({ detail: 'event_id must be a UUID or hex hash' });

    const eventId = crypto.randomUUID();
    for (let i = 0; i < 2; i += 1) {
      const ok = await call('/v1/metrics/events', {
        method: 'POST',
        body: JSON.stringify({ event_type: 'capture', event_id: eventId }),
      });
      expect(ok.status).toBe(200);
    }
    const rows = sqlite.prepare('SELECT count(*) AS n FROM usage_log').get() as { n: number };
    expect(Number(rows.n)).toBe(1);

    // UUID 大小写必须归一到同一条，否则唯一索引（大小写敏感）会放行第二条。
    const mixed = crypto.randomUUID();
    for (const value of [mixed.toUpperCase(), mixed.toLowerCase()]) {
      const ok = await call('/v1/metrics/events', {
        method: 'POST',
        body: JSON.stringify({ event_type: 'capture', event_id: value }),
      });
      expect(ok.status).toBe(200);
    }
    const mixedRows = sqlite.prepare('SELECT count(*) AS n FROM usage_log WHERE event_id = ?')
      .get(mixed.toLowerCase()) as { n: number };
    expect(Number(mixedRows.n)).toBe(1);
    sqlite.close();
  });

  it('DELETE /v1/me/data 清掉资料、事项、R2 对象与 D1 索引', async () => {
    const { sqlite, d1 } = openMigratedD1();
    const bucket = new MemoryBucket();
    env = {
      ...env,
      DB: d1 as unknown as D1Database,
      JELLIT_OBJECTS: bucket as unknown as R2Bucket,
    } as Env;
    app = makeApp(env);

    const putProfile = await call('/v1/me/profile', {
      method: 'PUT',
      body: JSON.stringify({ nickname: '小P' }),
    });
    expect(putProfile.status).toBe(200);

    const upload = await call('/v1/attachments', {
      method: 'POST',
      body: new Uint8Array([1, 2, 3, 4]),
      headers: { 'content-type': 'text/plain' },
    });
    expect(upload.status).toBe(201);
    const attachmentId = ((await upload.json()) as { id: string }).id;
    expect(bucket.objects.size).toBe(1);

    const deleted = await call('/v1/me/data', { method: 'DELETE' });
    expect(deleted.status).toBe(200);
    const body = (await deleted.json()) as Record<string, unknown>;
    expect(body.deleted_object_keys).toBe(1);
    expect(body.deleted_object_index_rows).toBe(1);
    expect(String(body.message)).toContain('含附件');

    const profile = await call('/v1/me/profile');
    expect(profile.status).toBe(200);
    expect(((await profile.json()) as { nickname: string | null }).nickname).toBeNull();
    expect(await binding.hubFor(SUB).listItems()).toEqual([]);

    const gone = await call(`/v1/attachments/${attachmentId}`);
    expect(gone.status).toBe(404);
    expect(bucket.objects.size).toBe(0);
    const index = sqlite.prepare('SELECT count(*) AS n FROM object_index').get() as { n: number };
    expect(Number(index.n)).toBe(0);
    sqlite.close();
  });

  it('R2 未绑定时 DELETE /v1/me/data 503 且不删除任何数据', async () => {
    const { sqlite, d1 } = openMigratedD1();
    env = { ...env, DB: d1 as unknown as D1Database } as Env;
    app = makeApp(env);

    await call('/v1/me/profile', { method: 'PUT', body: JSON.stringify({ nickname: '小P' }) });
    const deleted = await call('/v1/me/data', { method: 'DELETE' });
    expect(deleted.status).toBe(503);
    const body = (await deleted.json()) as Record<string, unknown>;
    expect(body.deleted_object_keys).toBe(0);
    expect(body.failure_stage).toBe('object_storage');
    expect(String(body.message)).toContain('R2 未绑定');
    expect(String(body.message)).toContain('未删除任何数据');
    expect(String(body.message)).not.toContain('全部数据已删除');
    // 屏障/DO 都未动，资料仍在。
    const profile = await call('/v1/me/profile');
    expect(((await profile.json()) as { nickname: string | null }).nickname).toBe('小P');
    sqlite.close();
  });

  it('删除进行中拒绝上传，完成后上传恢复，且不留孤儿 R2 对象', async () => {
    const { sqlite, d1 } = openMigratedD1();
    const bucket = new GatedBucket();
    env = { ...env, DB: d1 as unknown as D1Database, JELLIT_OBJECTS: bucket as unknown as R2Bucket } as Env;
    app = makeApp(env);

    const first = await call('/v1/attachments', {
      method: 'POST',
      body: new Uint8Array([1]),
      headers: { 'content-type': 'text/plain' },
    });
    expect(first.status).toBe(201);
    expect(bucket.inner.objects.size).toBe(1);

    const deleting = call('/v1/me/data', { method: 'DELETE' });
    await bucket.deleteStarted;

    const during = await call('/v1/attachments', {
      method: 'POST',
      body: new Uint8Array([2]),
      headers: { 'content-type': 'text/plain' },
    });
    expect(during.status).toBe(409);
    expect(await during.json()).toEqual({ detail: 'account deletion in progress' });
    expect(bucket.inner.objects.size).toBe(1);

    bucket.release();
    const deleted = await deleting;
    expect(deleted.status).toBe(200);
    expect(bucket.inner.objects.size).toBe(0);
    const index = sqlite.prepare('SELECT count(*) AS n FROM object_index').get() as { n: number };
    expect(Number(index.n)).toBe(0);

    const after = await call('/v1/attachments', {
      method: 'POST',
      body: new Uint8Array([3]),
      headers: { 'content-type': 'text/plain' },
    });
    expect(after.status).toBe(201);
    expect(bucket.inner.objects.size).toBe(1);
    sqlite.close();
  });

  it('R2 运营失败返回 503 object_storage，并保留删除屏障', async () => {
    const { sqlite, d1 } = openMigratedD1();
    const bucket = new FailingDeleteBucket();
    env = { ...env, DB: d1 as unknown as D1Database, JELLIT_OBJECTS: bucket as unknown as R2Bucket } as Env;
    app = makeApp(env);

    await call('/v1/attachments', {
      method: 'POST',
      body: new Uint8Array([1]),
      headers: { 'content-type': 'text/plain' },
    });
    const deleted = await call('/v1/me/data', { method: 'DELETE' });
    expect(deleted.status).toBe(503);
    const body = (await deleted.json()) as Record<string, unknown>;
    expect(body.failure_stage).toBe('object_storage');
    expect(String(body.message)).toContain('R2');

    // 屏障未清：后续上传仍被拒绝，不能产生新对象。
    const blocked = await call('/v1/attachments', {
      method: 'POST',
      body: new Uint8Array([2]),
      headers: { 'content-type': 'text/plain' },
    });
    expect(blocked.status).toBe(409);
    expect(bucket.inner.objects.size).toBe(1);
    sqlite.close();
  });

  it('键集 6 轮不稳定时 503，屏障保留且上传继续 409', async () => {
    const { sqlite, d1 } = openMigratedD1();
    const bucket = new MemoryBucket();
    env = { ...env, DB: d1 as unknown as D1Database, JELLIT_OBJECTS: bucket as unknown as R2Bucket } as Env;
    app = makeApp(env);

    await call('/v1/attachments', {
      method: 'POST',
      body: new Uint8Array([1]),
      headers: { 'content-type': 'text/plain' },
    });
    const hash = await subHash(SUB);
    sqlite.exec(`
      CREATE TRIGGER grow_object_index
      AFTER UPDATE OF deleted_at ON object_index
      WHEN NEW.deleted_at IS NOT NULL AND NEW.sub_hash = '${hash}'
      BEGIN
        INSERT INTO object_index (sub_hash, object_key, kind, bytes, sha256, created_at, deleted_at)
        VALUES ('${hash}', 'u/${hash}/attachments/g' || hex(randomblob(4)), 'attachments', 1, '${'a'.repeat(64)}', 1, NULL);
      END;
    `);

    const deleted = await call('/v1/me/data', { method: 'DELETE' });
    expect(deleted.status).toBe(503);
    const body = (await deleted.json()) as Record<string, unknown>;
    expect(body.failure_stage).toBe('object_storage');
    const barrier = sqlite
      .prepare('SELECT 1 AS present FROM account_deletion_barriers WHERE sub_hash = ?')
      .get(hash);
    expect(barrier).toBeDefined();

    const blocked = await call('/v1/attachments', {
      method: 'POST',
      body: new Uint8Array([2]),
      headers: { 'content-type': 'text/plain' },
    });
    expect(blocked.status).toBe(409);
    sqlite.close();
  });

  it('D1 运营失败返回 503 d1，并保留删除屏障', async () => {
    const { sqlite, d1 } = openMigratedD1();
    const failingD1 = {
      prepare(sql: string) {
        if (/DELETE FROM object_index/i.test(sql)) throw new Error('d1 purge failed');
        return d1.prepare(sql);
      },
      batch: d1.batch.bind(d1),
    };
    const bucket = new MemoryBucket();
    env = {
      ...env,
      DB: failingD1 as unknown as D1Database,
      JELLIT_OBJECTS: bucket as unknown as R2Bucket,
    } as Env;
    app = makeApp(env);

    await call('/v1/attachments', {
      method: 'POST',
      body: new Uint8Array([1]),
      headers: { 'content-type': 'text/plain' },
    });
    const deleted = await call('/v1/me/data', { method: 'DELETE' });
    expect(deleted.status).toBe(503);
    const body = (await deleted.json()) as Record<string, unknown>;
    expect(body.failure_stage).toBe('d1');
    expect(String(body.message)).toContain('D1');

    const blocked = await call('/v1/attachments', {
      method: 'POST',
      body: new Uint8Array([2]),
      headers: { 'content-type': 'text/plain' },
    });
    expect(blocked.status).toBe(409);
    sqlite.close();
  });
});
