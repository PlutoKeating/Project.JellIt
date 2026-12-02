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

  it('signals accepted and me/data purges DO rows; missing R2 fails closed instead of claiming full deletion', async () => {
    const s = await call('/v1/signals', { method: 'POST', body: JSON.stringify({ signal_type: 'usage', payload: { free_slot: true } }) });
    expect(s.status).toBe(200);
    const d = await call('/v1/me/data', { method: 'DELETE' });
    // 本测试没有 R2/D1 绑定：DO 已清空，但附件无法删除，必须 503 说明部分完成。
    expect(d.status).toBe(503);
    const body = (await d.json()) as { message: string; deleted_attachments: boolean };
    expect(body.deleted_attachments).toBe(false);
    expect(body.message).toContain('附件和导出对象未删除');
    expect(await binding.hubFor('user-integration').listItems()).toEqual([]);
  });
});
