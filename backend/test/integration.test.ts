// 进程内 e2e：真的 Worker 应用（makeApp）+ 真的 UserStore（node:sqlite DO 适配器）+ 假的账号服务。
// Task 5 起请求路径不再经过旧 Node 数据服务；这里覆盖 capture → now → decision → guardrails →
// signals → me/data 的完整链路。真实 Miniflare/DO 运行时另在部署前联调。
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import type { Env } from '../src/config';
import { makeApp } from '../src/app';
import { createLocalHubBinding } from './helpers/local-hub';

describe('integration e2e（Worker + 每用户 DO store）', () => {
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
      env,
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
      sub: 'user-integration',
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
      CAUSALLY_CLIENT_IDS: 'jellit-app,jellit-web',
      USER_HUB: binding.binding,
      APP_ENV: 'development',
      QUIET_HOURS_START: '23:30',
      QUIET_HOURS_END: '08:30',
      MAX_NUDGE_BUDGET: '3',
    } as unknown as Env;
    app = makeApp(env);
  });

  it('capture -> now shows window with reason', async () => {
    const cap = await call('/v1/items/capture', {
      method: 'POST',
      body: JSON.stringify({
        raw_text: '月底还信用卡',
        category: 'return',
        due_at: new Date(Date.now() + 5 * 86400_000).toISOString(),
      }),
    });
    expect(cap.status).toBe(200);
    const capBody = (await cap.json()) as { item: { id: string }; message: string };
    expect(capBody.message).toBe('记下了：不急，但我帮您盯着。');

    const r = await call('/v1/now');
    expect(r.status).toBe(200);
    const nowBody = (await r.json()) as { item: { id: string; reason_code: string; options: { code: string }[] } };
    expect(nowBody.item.id).toBe(capBody.item.id);
    expect(nowBody.item.reason_code).toBe('due_soon');
    // return 属于兜底类目：rescue 应出现
    expect(nowBody.item.options.map((o) => o.code)).toEqual(['now', 'later', 'drop', 'rescue']);
  });

  it('later does not immediately re-serve the same item at top', async () => {
    await call('/v1/items/capture', {
      method: 'POST',
      body: JSON.stringify({ raw_text: '月底报销', category: 'bill', due_at: new Date(Date.now() + 2 * 86400_000).toISOString() }),
    });
    await call('/v1/items/capture', {
      method: 'POST',
      body: JSON.stringify({ raw_text: '回小明消息', category: 'social' }),
    });
    const r1 = await call('/v1/now');
    const first = ((await r1.json()) as { item: { id: string } }).item;
    await call(`/v1/items/${first.id}/decision`, { method: 'POST', body: JSON.stringify({ decision: 'later' }) });
    const r2 = await call('/v1/now');
    const second = ((await r2.json()) as { item: { id: string } }).item;
    expect(second.id).not.toBe(first.id); // 刚晚点的事项不立刻回顶
    const list = await call('/v1/items?status=parked');
    const parked = (await list.json()) as { id: string }[];
    expect(parked.map((i) => i.id)).toContain(first.id); // 且已回 parked，可恢复
  });

  it('guardrails persist across client instances', async () => {
    await call('/v1/guardrails', { method: 'PUT', body: JSON.stringify({ max_nudge_budget: 5 }) });
    const g = await call('/v1/guardrails');
    expect(((await g.json()) as { max_nudge_budget: number }).max_nudge_budget).toBe(5);
    // 同一用户在另一个 Worker 实例（同一 DO）上读到同一份护栏
    const second = makeApp(env);
    const res = await second.request('/v1/guardrails', { headers: { Authorization: `Bearer ${token}` } }, env);
    expect(((await res.json()) as { max_nudge_budget: number }).max_nudge_budget).toBe(5);
  });

  it('rechecks the same delegation at both visible boundaries and shares a single window claim', async () => {
    const hub = binding.hubFor('user-integration');
    await hub.writeGuardrails({ quiet_hours_start: '00:00', quiet_hours_end: '00:00' });
    const sourceItemId = 'b'.repeat(32);
    const receipt = await hub.handoff({ sourceProduct: 'sayit', sourceItemId, sourceRevision: 1,
      idempotencyKey: `sayit:${sourceItemId}:1`, derived: { title: 'CANARY', dueAt: new Date(Date.now() + 86400000).toISOString() } });
    const req = { schema_version: 'jellit.window.claim.v1', item_id: receipt.item_id, reason_code: 'due_soon', updated_at: (await hub.getItem(receipt.item_id))!.updated_at };
    const local = async () => (await call('/v1/now/claim', { method: 'POST', body: JSON.stringify(req) })).json() as Promise<{delivery: unknown}>;
    expect(await (await call('/v1/now')).text()).not.toContain('CANARY');
    expect((await local()).delivery).toBeNull();
    let change: Record<string, unknown> = {};
    let duringCheck: (() => Promise<unknown>) | undefined;
    env.SAYIT_ACTION_VERIFY = { fetch: async (url, init) => {
      expect(String(url)).toBe('https://sayit.internal/v1/action/verify');
      const body = JSON.parse(String(init?.body));
      expect(body).toEqual({ schema_version: 'sayit.action.verify.v1', sub: 'user-integration', source_item_id: sourceItemId, source_revision: 1 });
      await duringCheck?.();
      return Response.json({ ...body, authorized: true, actionable: true, ...change });
    } };
    for (change of [{ authorized: false }, { actionable: false }, { sub: 'other' }, { source_revision: 2 }, { schema_version: 'future' }]) {
      expect((await local()).delivery).toBeNull();
      expect(await (await call('/v1/now')).text()).not.toContain('CANARY');
    }
    change = {};
    const claims = await Promise.all([local(), local()]);
    expect(claims.filter(r => r.delivery)).toHaveLength(1);
    expect(await (await call('/v1/now')).text()).not.toContain('CANARY');
    expect(await hub.countNudgesForItem(req.item_id)).toBe(1);
    duringCheck = () => hub.decide({ itemId: req.item_id, decision: 'now' });
    req.updated_at = (await hub.getItem(req.item_id))!.updated_at;
    expect((await local()).delivery).toBeNull();
    expect((await hub.getItem(req.item_id))!.status).toBe('done');
  });

  it('an unavailable delegated candidate does not suppress a native opportunity', async () => {
    const hub = binding.hubFor('user-integration');
    await hub.writeGuardrails({ quiet_hours_start: '00:00', quiet_hours_end: '00:00' });
    await hub.handoff({ sourceProduct: 'sayit', sourceItemId: 'a'.repeat(32), sourceRevision: 1,
      idempotencyKey: 's:1', derived: { title: 'CANARY', dueAt: new Date(Date.now() + 86400000).toISOString() } });
    const native = await hub.capture({ rawText: 'native' });
    const output = (await (await call('/v1/now')).json()) as {item: { id: string }};
    expect(output.item.id).toBe(native.item_id);
    expect(await hub.countNudgesForItem(native.item_id)).toBe(1);
  });

  it('discards an in-flight positive when the source changes, then serves only the new revision', async () => {
    const hub = binding.hubFor('user-integration');
    await hub.writeGuardrails({ quiet_hours_start: '00:00', quiet_hours_end: '00:00' });
    const sourceItemId = 'c'.repeat(32);
    const put = (rev: number, title: string) => hub.handoff({ sourceProduct: 'sayit', sourceItemId,
      sourceRevision: rev, idempotencyKey: `sayit:${sourceItemId}:${rev}`,
      derived: { title, dueAt: new Date(Date.now() + 86400000).toISOString() } });
    const receipt = await put(1, 'STALE_CANARY');
    env.SAYIT_ACTION_VERIFY = { fetch: async (_url, init) => {
      const check = JSON.parse(String(init?.body));
      if (check.source_revision === 1) await put(2, 'new title');
      return Response.json({ ...check, authorized: true, actionable: true });
    } };
    expect((await (await call('/v1/now')).json() as {item: unknown}).item).toBeNull();
    expect(await hub.countNudgesForItem(receipt.item_id)).toBe(0);
    const accepted = await (await call('/v1/now')).text();
    expect(accepted).toContain('new title');
    expect(accepted).not.toContain('STALE_CANARY');
    expect(await hub.countNudgesForItem(receipt.item_id)).toBe(1);
  });

  it('single item fully deferred: same item served but nudge suppressed', async () => {
    const existing = (await (await call('/v1/items')).json()) as { id: string }[];
    for (const item of existing) await call(`/v1/items/${item.id}`, { method: 'DELETE' });

    // 静默时段 start===end ⇒ 永不静默：保证首轮 now 必然 nudge
    await call('/v1/guardrails', {
      method: 'PUT',
      body: JSON.stringify({ quiet_hours_start: '00:00', quiet_hours_end: '00:00', max_nudge_budget: 3 }),
    });
    const cap = await call('/v1/items/capture', {
      method: 'POST',
      body: JSON.stringify({ raw_text: '整理月报', category: 'work' }),
    });
    expect(cap.status).toBe(200);
    const itemId = ((await cap.json()) as { item: { id: string } }).item.id;
    const hub = binding.hubFor('user-integration');

    const r1 = await call('/v1/now');
    expect(r1.status).toBe(200);
    expect(((await r1.json()) as { item: { id: string } }).item.id).toBe(itemId);
    expect(await hub.countNudgesForItem(itemId)).toBe(1); // 首轮 now 已 nudge

    await call(`/v1/items/${itemId}/decision`, { method: 'POST', body: JSON.stringify({ decision: 'later' }) });

    const r2 = await call('/v1/now');
    expect(r2.status).toBe(200);
    const body2 = (await r2.json()) as { item: { id: string; status: string } };
    expect(body2.item.id).toBe(itemId); // 全 defer 回退：同一事项仍被动可见
    expect(body2.item.status).not.toBe('nudged'); // 该轮响应不置 nudged
    expect(await hub.countNudgesForItem(itemId)).toBe(1); // 该轮抑制 nudge，nudge 数不变
  });

  it('signals accepted; me/data without D1/R2 fails closed instead of claiming deletion', async () => {
    const s = await call('/v1/signals', { method: 'POST', body: JSON.stringify({ signal_type: 'usage', payload: { free_slot: true } }) });
    expect(s.status).toBe(200);
    const d = await call('/v1/me/data', { method: 'DELETE' });
    // 本测试没有 D1/R2 绑定：删除不能开始，必须 503 且不谎报。
    expect(d.status).toBe(503);
    const body = (await d.json()) as { failure_stage: string; message: string; deleted_object_keys: number };
    expect(body.failure_stage).toBe('d1');
    expect(body.deleted_object_keys).toBe(0);
    expect(body.message).toContain('未删除任何数据');
  });
});
