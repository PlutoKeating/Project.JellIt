// Task 7：行为结果流与行动合同的 HTTP 行为。
// 行为流：快照只读、事件游标边界、投递回执不等于完成、反馈幂等、删除回执不含内容。
// 行动链：SayIt 托付幂等、来源修订更新派生字段但不覆盖用户编辑/终态/muted、取消停止未来窗口。
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { makeApp } from '../src/app';
import type { Env } from '../src/config';
import { subHash } from '../src/lib/causally';
import { ConflictError } from '../src/do/tx';
import { revertAction } from '../src/services/agent';
import type { UserData } from '../src/store/user-data';
import { UserStore } from '../src/store/user-store';
import { FailingDeleteBucket, MemoryBucket } from './helpers/memory-r2';
import { openNodeStorage } from './helpers/node-storage';
import { openMigratedD1 } from './helpers/sqlite-d1';
import { createLocalHubBinding } from './helpers/local-hub';

const CLIENT_IDS = ['jellit-app', 'jellit-web'];
const SUB = 'user-task7';

function count(db: ReturnType<typeof openNodeStorage>['db'], table: string): number {
  const row = db.prepare(`SELECT count(*) AS c FROM ${table}`).get() as { c: number } | undefined;
  return Number(row?.c ?? 0);
}

describe('Task 7 行为流与行动合同', () => {
  let server: Server;
  let issuer: string;
  let privateKey: CryptoKey;
  let app: ReturnType<typeof makeApp>;
  let env: Env;
  let store: UserStore;
  let db: ReturnType<typeof openNodeStorage>['db'];
  let d1: ReturnType<typeof openMigratedD1>['d1'];
  let sqlite: ReturnType<typeof openMigratedD1>['sqlite'];
  let closeStorage: () => void;
  let behaviorToken: string;
  let behaviorWriteToken: string;
  let feedbackWriteToken: string;
  let itemsToken: string;
  let handoffReadToken: string;
  let handoffWriteToken: string;

  const tokenFor = (scopes: string[], claims: Record<string, unknown> = {}, iss = `${issuer}/`) =>
    new SignJWT({ sub: SUB, client_id: 'jellit-app', scp: scopes, ...claims })
      .setProtectedHeader({ alg: 'RS256', kid: 'access' })
      .setIssuer(iss)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(privateKey);

  const call = (path: string, token: string, init: RequestInit = {}) =>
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
    const pair = await generateKeyPair('RS256');
    privateKey = pair.privateKey;
    const jwks = JSON.stringify({
      keys: [{ ...(await exportJWK(pair.publicKey)), kid: 'access', alg: 'RS256', use: 'sig' }],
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
    behaviorToken = await tokenFor(['jellit.behavior.read'], { client_id: 'gleanit-jellit-reader' });
    behaviorWriteToken = await tokenFor(['jellit.behavior.write']);
    feedbackWriteToken = await tokenFor(['jellit.feedback.write']);
    itemsToken = await tokenFor(['jellit.items.read', 'jellit.items.write']);
    handoffReadToken = await tokenFor(
      ['openid', 'offline_access', 'jellit.handoff.read', 'jellit.handoff.write'],
      { client_id: 'sayit-jellit-handoff' },
    );
    handoffWriteToken = handoffReadToken;
  });

  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  beforeEach(() => {
    const opened = openNodeStorage();
    db = opened.db;
    const migrated = openMigratedD1();
    sqlite = migrated.sqlite;
    d1 = migrated.d1;
    const bucket = new MemoryBucket();
    closeStorage = () => {
      opened.db.close();
      sqlite.close();
    };
    store = new UserStore(opened.storage);
    const hub = new Proxy(store, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => Promise.resolve(value.apply(target, args));
      },
    }) as unknown as UserData;
    const binding = {
      idFromName: (name: string) => name,
      get: () => hub,
    };
    env = {
      CAUSALLY_ISSUER: issuer,
      CAUSALLY_CLIENT_IDS: CLIENT_IDS.join(','),
      USER_HUB: binding,
      DB: d1 as unknown as D1Database,
      JELLIT_OBJECTS: bucket as unknown as R2Bucket,
      APP_ENV: 'development',
    } as unknown as Env;
    app = makeApp(env);
  });

  afterEach(() => closeStorage());

  const headCursor = () =>
    Number((db.prepare('SELECT head_cursor FROM behavior_cursors WHERE id = 1').get() as { head_cursor: number } | undefined)?.head_cursor ?? 0);

  function handoffBody(overrides: Record<string, unknown> = {}) {
    return {
      schema_version: 'jellit.action.v1',
      idempotency_key: 'sayit-handoff-1',
      source_product: 'sayit',
      source_item_id: 'record-42',
      source_revision: 1,
      derived: { title: '下周五前退掉这双鞋', due_at: '2026-12-11T00:00:00.000Z', category: 'life' },
      ...overrides,
    };
  }

  describe('鉴权与 scope', () => {
    const reader = 'gleanit-jellit-reader';
    const handoff = 'sayit-jellit-handoff';
    const read = 'jellit.behavior.read';
    const handoffScopes = ['openid', 'offline_access', 'jellit.handoff.read', 'jellit.handoff.write'];

    it('独立委托与第一方按签名 sub 寻址；两个账号的同名来源不会串读', async () => {
      const local = createLocalHubBinding();
      env = { ...env, USER_HUB: local.binding as unknown as Env['USER_HUB'] };
      try {
        const writeA = await tokenFor(handoffScopes, { client_id: handoff });
        const post = await call('/v1/handoffs', writeA, { method: 'POST', body: JSON.stringify(handoffBody()) });
        expect(post.status).toBe(200);
        const receipt = await post.json() as { item_id: string };
        const path = '/v1/handoffs/sayit/record-42';
        for (const sub of [SUB, 'other-user']) {
          const grant = await tokenFor(handoffScopes, { client_id: handoff, sub, aud: handoff });
          expect((await call(path, grant)).status).toBe(sub === SUB ? 200 : 404);
          const token = await tokenFor([read], { client_id: reader, sub });
          for (const route of ['/v1/behavior/snapshot', '/v1/behavior/events?after=0']) {
            const res = await call(route, token);
            expect(res.status).toBe(200);
            expect((await res.text()).includes(receipt.item_id)).toBe(sub === SUB);
          }
        }
        const items = await call('/v1/items', itemsToken);
        expect(items.status).toBe(200);
        expect(await items.json()).toContainEqual(expect.objectContaining({ id: receipt.item_id }));
        expect((await call(path, writeA)).status).toBe(200);
        const readOnly = await tokenFor(['jellit.handoff.read'], { client_id: handoff });
        for (const route of ['/v1/handoffs', '/v1/handoffs/cancel', '/v1/handoffs/delete']) {
          expect((await call(route, readOnly, { method: 'POST' })).status).toBe(403);
        }
        for (const action of ['cancel', 'delete']) {
          const res = await call(`/v1/handoffs/${action}`, writeA, {
            method: 'POST', body: JSON.stringify(handoffBody({ source_revision: 2, idempotency_key: action })),
          });
          expect(res.status).toBe(200);
        }
      } finally {
        local.close();
      }
    });

    it('即使签发了额外 scope，委托客户端也不能越过路由边界', async () => {
      const scopes = [read, 'jellit.behavior.write', 'jellit.feedback.write', 'jellit.handoff.read', 'jellit.handoff.write', 'jellit.items.read', 'jellit.items.write'];
      for (const client_id of [reader, handoff]) {
        const token = await tokenFor(scopes, { client_id });
        for (const [method, path] of [
          ['GET', '/v1/items'], ['POST', '/v1/items/capture'], ['POST', '/v1/behavior/delivery'], ['POST', '/v1/feedback'],
          ...(client_id === reader ? [['POST', '/v1/handoffs'], ['GET', '/v1/handoffs/sayit/record-42'], ['HEAD', '/v1/behavior/snapshot']] : [['GET', '/v1/behavior/events?after=0']]),
        ]) expect((await call(path, token, { method })).status).toBe(403);
      }
      expect(headCursor()).toBe(0);
    });

    it('只接受 Hydra access token 的 client_id + scp 生产形状；aud 缺省或空数组可用', async () => {
      const path = '/v1/behavior/snapshot';
      // 由 Luwu 固定的 oryd/hydra:v26.2.0 隔离实例完成授权码 + S256 换码后脱敏所得。
      const isolatedHydraAccess = { client_id: reader, aud: [], ext: {} };
      for (const claims of [
        { client_id: reader },
        isolatedHydraAccess,
        { client_id: reader, aud: reader },
        { client_id: reader, aud: [reader] },
      ]) {
        expect((await call(path, await tokenFor([read], claims))).status).toBe(200);
      }
      for (const claims of [
        { client_id: reader, aud: 'jellit-app' }, { client_id: 'jellit-app', aud: reader },
        { client_id: undefined, azp: reader }, { client_id: undefined, aud: reader }, { client_id: handoff, aud: reader },
        { client_id: reader, azp: reader }, { client_id: reader, azp: handoff }, { client_id: reader, aud: [reader, 'other-api'] },
        ...[null, 42, ''].map(aud => ({ client_id: reader, aud })),
      ]) expect((await call(path, await tokenFor([read], claims))).status).toBe(403);
      expect((await call(path, await tokenFor([read], { client_id: reader, sub: '' }))).status).toBe(401);
      expect((await call(path, await tokenFor(['openid'], { client_id: reader }))).status).toBe(403);
      expect((await call(path, await tokenFor([], { client_id: reader, scp: undefined, scope: read }))).status).toBe(403);
      for (const marker of [{ token_use: 'id' }, { nonce: 'n' }, { at_hash: 'h' }, { c_hash: 'h' }]) {
        expect((await call(path, await tokenFor([read], { client_id: reader, ...marker }))).status).toBe(403);
      }
      expect((await call(path, await tokenFor([read], { client_id: reader }, 'https://other.invalid/'))).status).toBe(401);
      const signed = (key: CryptoKey, exp: number) => new SignJWT({ sub: SUB, client_id: reader, scp: [read] })
        .setProtectedHeader({ alg: 'RS256', kid: 'access' }).setIssuer(`${issuer}/`).setExpirationTime(exp).sign(key);
      expect((await call(path, await signed(privateKey, 1))).status).toBe(401);
      const otherKey = (await generateKeyPair('RS256')).privateKey;
      expect((await call(path, await signed(otherKey, Math.floor(Date.now() / 1000) + 300))).status).toBe(401);
    });

    it('普通 jellit-web 与非精确 scope 不能使用委托路由', async () => {
      const path = '/v1/behavior/snapshot';
      for (const client_id of ['jellit-app', 'jellit-web']) {
        const ordinary = await tokenFor([
          read, 'jellit.handoff.read', 'jellit.handoff.write',
        ], { client_id });
        for (const [method, route] of [
          ['GET', path], ['GET', '/v1/behavior/events?after=0'], ['GET', '/v1/handoffs/sayit/record-42'], ['POST', '/v1/handoffs'],
        ]) expect((await call(route, ordinary, { method })).status).toBe(403);
      }
      expect((await call(path, await tokenFor([read, 'jellit.behavior.write'], { client_id: reader }))).status).toBe(403);
      expect((await call(path, await tokenFor([read, read], { client_id: reader }))).status).toBe(403);
      expect((await call(path, await tokenFor([read], { client_id: reader, scope: `${read} jellit.behavior.write` }))).status).toBe(403);
      expect((await call('/v1/handoffs', await tokenFor(['jellit.handoff.write'], { client_id: handoff }), {
        method: 'POST', body: JSON.stringify(handoffBody()),
      })).status).toBe(403);
    });

    it('读取 Luwu 固定的 Hydra v26.2.0 生产配置和委托客户端合同', () => {
      const luwu = resolve(process.cwd(), '../../Project.Luwu');
      if (!existsSync(luwu)) throw new Error('Project.Luwu checkout is required for the cross-repository producer contract');
      const compose = readFileSync(resolve(luwu, 'deploy/gcp/Dockerfile'), 'utf8');
      const hydra = readFileSync(resolve(luwu, 'deploy/gcp/hydra/hydra.yml'), 'utf8');
      const clients = JSON.parse(readFileSync(resolve(luwu, 'deploy/gcp/clients.delegation-candidate.json'), 'utf8')) as {
        clients: { client_id: string; scope: string }[];
      };
      expect(compose).toContain('FROM oryd/hydra:v26.2.0 AS hydra');
      expect(hydra).toMatch(/access_token:\s*5m/);
      expect(hydra).toMatch(/access_token:\s*jwt/);
      expect(hydra).toMatch(/scope:\s*exact/);
      expect(clients.clients.map(({ client_id, scope }) => ({ client_id, scp: scope.split(' ') }))).toEqual([
        { client_id: handoff, scp: handoffScopes },
        { client_id: reader, scp: [read] },
      ]);
    });

    it('快照/事件只认 jellit.behavior.read；items scope 或缺失令牌 401', async () => {
      expect((await app.request('/v1/behavior/snapshot', {}, env as never)).status).toBe(401);
      expect((await call('/v1/behavior/snapshot', itemsToken)).status).toBe(403);
      expect((await call('/v1/behavior/snapshot', behaviorToken)).status).toBe(200);
    });

    it('读消费者不能伪造投递或反馈；写 scope 分离', async () => {
      const deliveryBody = { event_id: 'evt-scope-delivery', nudge_id: 'missing', status: 'delivered' };
      const feedbackBody = { event_id: 'evt-scope-feedback', rating: 3 };
      expect(
        (await call('/v1/behavior/delivery', behaviorToken, { method: 'POST', body: JSON.stringify(deliveryBody) })).status,
      ).toBe(403);
      expect(
        (await call('/v1/feedback', behaviorToken, { method: 'POST', body: JSON.stringify(feedbackBody) })).status,
      ).toBe(403);
      expect(
        (await call('/v1/behavior/delivery', behaviorWriteToken, { method: 'POST', body: JSON.stringify(deliveryBody) })).status,
      ).toBe(404);
      expect(
        (await call('/v1/feedback', feedbackWriteToken, { method: 'POST', body: JSON.stringify(feedbackBody) })).status,
      ).toBe(200);
    });

    it('行动接口只接受同时含 handoff.read / handoff.write 的精确委托令牌', async () => {
      expect((await call('/v1/handoffs/sayit/record-42', behaviorToken)).status).toBe(403);
      expect((await call('/v1/handoffs/sayit/record-42', handoffReadToken)).status).toBe(404);
      const write = await call('/v1/handoffs', handoffReadToken, { method: 'POST', body: JSON.stringify(handoffBody()) });
      expect(write.status).toBe(200);
    });
  });

  describe('行为快照', () => {
    it('只返回当前事项的稳定字段，无副作用，不含标题/正文/记忆', async () => {
      const raw = 'RAW-SNAPSHOT-SENTINEL-1';
      const title = 'TITLE-SNAPSHOT-SENTINEL-1';
      const memory = 'MEMORY-SNAPSHOT-SENTINEL-1';
      const captured = store.capture({ eventId: 'evt-snap', rawText: raw, title, dueAt: '2026-12-10T00:00:00.000Z' });
      store.upsertMemory({ key: 'private', content: memory });

      const eventsBefore = await (await call('/v1/behavior/events?after=0', behaviorToken)).json();
      const res = await call('/v1/behavior/snapshot', behaviorToken);
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        schema_version: string;
        generation: number;
        items: Record<string, unknown>[];
      };
      expect(body.schema_version).toBe('jellit.behavior.v1');
      expect(body.generation).toBe(1);
      expect(body.items).toHaveLength(1);
      expect(body.items[0]).toMatchObject({
        item_id: captured.item!.id,
        status: 'parked',
        revision: 1,
        muted: false,
      });
      const serialized = JSON.stringify(body);
      for (const sentinel of [raw, title, memory]) expect(serialized).not.toContain(sentinel);

      const eventsAfter = await (await call('/v1/behavior/events?after=0', behaviorToken)).json();
      expect(eventsAfter).toEqual(eventsBefore);
      expect(headCursor()).toBe(1);
    });
  });

  describe('行为事件游标', () => {
    it('缺 after 400、非法 after 400、超出 head 409、过旧 410', async () => {
      expect((await call('/v1/behavior/events', behaviorToken)).status).toBe(400);
      expect((await call('/v1/behavior/events?after=abc', behaviorToken)).status).toBe(400);
      expect((await call('/v1/behavior/events?after=-1', behaviorToken)).status).toBe(400);

      const empty = await call('/v1/behavior/events?after=0', behaviorToken);
      expect(empty.status).toBe(200);
      expect((await empty.json()) as { events: unknown[] }).toMatchObject({ head_cursor: 0, events: [] });

      for (let i = 0; i < 3; i += 1) store.capture({ eventId: `evt-cursor-${i}`, rawText: `事项 ${i}` });
      expect(headCursor()).toBe(3);

      expect((await call('/v1/behavior/events?after=4', behaviorToken)).status).toBe(409);

      db.prepare('UPDATE behavior_cursors SET oldest_cursor = 3 WHERE id = 1').run();
      const tooOld = await call('/v1/behavior/events?after=1', behaviorToken);
      expect(tooOld.status).toBe(410);
      expect(await tooOld.json()).toMatchObject({ detail: expect.stringMatching(/cursor/) });

      const stillValid = await call('/v1/behavior/events?after=2', behaviorToken);
      expect(stillValid.status).toBe(200);
      expect(((await stillValid.json()) as { events: { cursor: number }[] }).events.map((e) => e.cursor)).toEqual([3]);
    });

    it('按 cursor 升序分页，next_after/has_more 正确，重复拉取不推进服务端游标', async () => {
      for (let i = 0; i < 3; i += 1) store.capture({ eventId: `evt-page-${i}`, rawText: `分页 ${i}` });

      const first = await call('/v1/behavior/events?after=0&limit=2', behaviorToken);
      expect(first.status).toBe(200);
      const page = (await first.json()) as {
        events: { cursor: number }[];
        next_after: number;
        has_more: boolean;
        head_cursor: number;
      };
      expect(page.events.map((e) => e.cursor)).toEqual([1, 2]);
      expect(page.next_after).toBe(2);
      expect(page.has_more).toBe(true);
      expect(page.head_cursor).toBe(3);

      const second = await (await call(`/v1/behavior/events?after=${page.next_after}&limit=2`, behaviorToken)).json() as {
        events: { cursor: number }[];
        next_after: number;
        has_more: boolean;
      };
      expect(second.events.map((e) => e.cursor)).toEqual([3]);
      expect(second.has_more).toBe(false);
      expect(second.next_after).toBe(3);

      const repeat = await (await call('/v1/behavior/events?after=0&limit=2', behaviorToken)).json();
      expect(repeat).toEqual(page);
      expect(headCursor()).toBe(3);
    });

    it('删除事件写成只含 ID/类型/时间的墓碑，不含正文、来源或 payload', async () => {
      const raw = 'RAW-TOMBSTONE-SENTINEL-2';
      const title = 'TITLE-TOMBSTONE-SENTINEL-2';
      const captured = store.capture({ eventId: 'evt-tomb-capture', rawText: raw, title });
      store.deleteItem({ eventId: 'evt-tomb-delete', itemId: captured.item!.id });

      const res = await call('/v1/behavior/events?after=1', behaviorToken);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { events: Record<string, unknown>[] };
      expect(body.events).toHaveLength(1);
      const tombstone = body.events[0];
      expect(tombstone).toEqual({
        schema_version: 'jellit.behavior.v1',
        event_id: 'evt-tomb-delete',
        cursor: 2,
        aggregate_type: 'item',
        aggregate_id: captured.item!.id,
        kind: 'item.deleted',
        revision: 2,
        occurred_at: expect.any(String),
        recorded_at: expect.any(String),
        tombstone: true,
      });
      const serialized = JSON.stringify(body);
      for (const sentinel of [raw, title]) expect(serialized).not.toContain(sentinel);
    });

    it('同一投递事件重复上报返回同一 cursor/revision，不新增证据', async () => {
      const captured = store.capture({ eventId: 'evt-delivery-capture', rawText: '投递事项' });
      const opened = store.openWindow({
        eventId: 'evt-delivery-window',
        itemId: captured.item!.id,
        windowStart: '2026-12-02T09:00:00.000Z',
        windowEnd: '2026-12-02T11:00:00.000Z',
        reasonCode: 'manual_window',
        reasonText: '现在顺手',
      });
      const nudge = store.createNudge({
        eventId: 'evt-delivery-nudge',
        itemId: captured.item!.id,
        windowId: opened.window!.id,
        channel: 'push',
        title: '提醒',
        body: '正文',
        options: [{ code: 'now', label: '现在做', actionType: 'none' }],
      });
      const eventsBefore = count(db, 'behavior_events');

      const payload = { event_id: 'evt-receipt-1', nudge_id: nudge.nudgeId, status: 'delivered', channel: 'push' };
      const first = await call('/v1/behavior/delivery', behaviorWriteToken, { method: 'POST', body: JSON.stringify(payload) });
      expect(first.status).toBe(200);
      const firstBody = (await first.json()) as Record<string, unknown>;
      expect(firstBody).toMatchObject({ authority: 'delivery_receipt', completion: false, nudge_id: nudge.nudgeId });
      expect(count(db, 'behavior_events')).toBe(eventsBefore + 1);

      const second = await call('/v1/behavior/delivery', behaviorWriteToken, { method: 'POST', body: JSON.stringify(payload) });
      expect(second.status).toBe(200);
      expect(await second.json()).toEqual(firstBody);
      expect(count(db, 'behavior_events')).toBe(eventsBefore + 1);
    });
  });

  describe('投递与反馈不是完成', () => {
    it('投递必须带 event_id，否则无法保证幂等', async () => {
      const res = await call('/v1/behavior/delivery', behaviorWriteToken, {
        method: 'POST',
        body: JSON.stringify({ nudge_id: 'nudge-without-event', status: 'delivered' }),
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ detail: expect.stringMatching(/event_id/) });
    });

    it('权威投递回执不写决定、不把事项标为 done', async () => {
      const captured = store.capture({ eventId: 'evt-no-complete-capture', rawText: '只是收到提醒' });
      const opened = store.openWindow({
        eventId: 'evt-no-complete-window',
        itemId: captured.item!.id,
        windowStart: '2026-12-02T09:00:00.000Z',
        windowEnd: '2026-12-02T11:00:00.000Z',
        reasonCode: 'manual_window',
        reasonText: '现在顺手',
      });
      const nudge = store.createNudge({
        eventId: 'evt-no-complete-nudge',
        itemId: captured.item!.id,
        windowId: opened.window!.id,
        channel: 'push',
        title: '提醒',
        body: '正文',
        options: [{ code: 'now', label: '现在做', actionType: 'none' }],
      });

      const res = await call('/v1/behavior/delivery', behaviorWriteToken, {
        method: 'POST',
        body: JSON.stringify({ event_id: 'evt-no-complete-delivery', nudge_id: nudge.nudgeId, status: 'delivered' }),
      });
      expect(res.status).toBe(200);
      expect(count(db, 'decisions')).toBe(0);
      expect(store.getItem(captured.item!.id)?.status).toBe('parked');
      const event = db
        .prepare('SELECT kind, authority, payload FROM behavior_events WHERE event_id = ?')
        .get('evt-no-complete-delivery') as { kind: string; authority: string; payload: string };
      expect(event.kind).toBe('nudge.delivered');
      expect(event.authority).toBe('delivery_receipt');
      expect(event.payload).not.toContain('done');
    });

    it('反馈幂等，评论正文不进入行为事件', async () => {
      const captured = store.capture({ eventId: 'evt-feedback-capture', rawText: '反馈事项' });
      const decision = store.decide({ eventId: 'evt-feedback-decision', itemId: captured.item!.id, decision: 'later' });
      const comment = 'FEEDBACK-COMMENT-SENTINEL-3';
      const payload = {
        event_id: 'evt-feedback-1',
        decision_id: decision.decisionId,
        feedback_type: 'explicit',
        rating: 4,
        comment,
      };

      const first = await call('/v1/feedback', feedbackWriteToken, { method: 'POST', body: JSON.stringify(payload) });
      expect(first.status).toBe(200);
      const firstBody = (await first.json()) as Record<string, unknown>;
      expect(firstBody.feedback_id).toBeTruthy();
      expect(JSON.stringify(firstBody)).not.toContain(comment);
      const eventsBefore = count(db, 'behavior_events');

      const second = await call('/v1/feedback', feedbackWriteToken, { method: 'POST', body: JSON.stringify(payload) });
      expect(await second.json()).toEqual(firstBody);
      expect(count(db, 'behavior_events')).toBe(eventsBefore);
      expect(count(db, 'feedback')).toBe(1);
      const event = db.prepare('SELECT payload, result_json FROM behavior_events WHERE event_id = ?').get('evt-feedback-1');
      expect(JSON.stringify(event)).not.toContain(comment);
    });

    it('不存在的 decision_id 返回 404，而不是外键错误 500', async () => {
      const res = await call('/v1/feedback', feedbackWriteToken, {
        method: 'POST',
        body: JSON.stringify({ event_id: 'evt-feedback-missing-parent', decision_id: 'missing-decision', rating: 4 }),
      });
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ detail: 'decision not found' });
      expect(count(db, 'feedback')).toBe(0);
    });
  });

  describe('删除回执 capability', () => {
    it('账号已 410 后仍凭 sub_hash 读取；无需访问令牌，不含账号名或内容', async () => {
      const hash = await subHash(SUB);
      const deletedAt = Date.now();
      sqlite.prepare('INSERT INTO deleted_subs (sub_hash, deleted_at) VALUES (?, ?)').run(hash, deletedAt);
      sqlite
        .prepare("INSERT INTO deletion_receipts (sub_hash, deleted_at, kind, version, state) VALUES (?, ?, ?, ?, 'scheduled')")
        .run(hash, deletedAt, 'account_purged', 1);

      expect((await call('/v1/behavior/snapshot', behaviorToken)).status).toBe(410);

      const res = await app.request(`/v1/behavior/deletion/${hash}`, {}, env as never);
      expect(res.status).toBe(200);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body).toEqual({
        deleted: true,
        deleted_at: deletedAt,
        kind: 'account_purged',
        version: 1,
        state: 'scheduled',
      });
      expect(Object.keys(body).sort()).toEqual(['deleted', 'deleted_at', 'kind', 'state', 'version']);
      expect(JSON.stringify(body)).not.toContain(SUB);
      expect(JSON.stringify(body)).not.toContain('nickname');
      expect(JSON.stringify(body)).not.toContain('title');
    });

    it('DELETE /v1/me/data 清理成功后回执为 complete；未知/非法 capability 404', async () => {
      const deleted = await call('/v1/me/data', itemsToken, { method: 'DELETE' });
      expect(deleted.status).toBe(200);

      const hash = await subHash(SUB);
      const row = sqlite
        .prepare('SELECT sub_hash, deleted_at, kind, version, state FROM deletion_receipts WHERE sub_hash = ?')
        .get(hash) as
        | { sub_hash: string; deleted_at: number; kind: string; version: number; state: string }
        | undefined;
      expect(row).toMatchObject({ sub_hash: hash, kind: 'user_data_delete', version: 1, state: 'complete' });

      const res = await app.request(`/v1/behavior/deletion/${hash}`, {}, env as never);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        deleted: true,
        deleted_at: row!.deleted_at,
        kind: 'user_data_delete',
        version: 1,
        state: 'complete',
      });

      expect((await app.request(`/v1/behavior/deletion/${'a'.repeat(64)}`, {}, env as never)).status).toBe(404);
      expect((await app.request('/v1/behavior/deletion/not-a-hash', {}, env as never)).status).toBe(404);
    });

    it('回执写入失败时 503 且不清除 DO 数据', async () => {
      const captured = store.capture({ eventId: 'evt-receipt-fail', rawText: '还在' });
      sqlite.exec('DROP TABLE deletion_receipts');

      const deleted = await call('/v1/me/data', itemsToken, { method: 'DELETE' });
      expect(deleted.status).toBe(503);
      expect(store.getItem(captured.item!.id)?.title).toBe('还在');
    });

    it('清理失败时回执保持 scheduled，不谎报 complete', async () => {
      store.capture({ eventId: 'evt-purge-fail', rawText: '会被 DO 清掉' });
      const failingEnv = {
        ...env,
        JELLIT_OBJECTS: new FailingDeleteBucket() as unknown as R2Bucket,
      } as Env;
      const failingApp = makeApp(failingEnv);
      const upload = await failingApp.request(
        '/v1/attachments',
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${itemsToken}`, 'content-type': 'text/plain' },
          body: new Uint8Array([1]),
        },
        failingEnv,
      );
      expect(upload.status).toBe(201);
      const deleted = await failingApp.request(
        '/v1/me/data',
        { method: 'DELETE', headers: { Authorization: `Bearer ${itemsToken}` } },
        failingEnv,
      );
      expect(deleted.status).toBe(503);
      const hash = await subHash(SUB);
      const row = sqlite
        .prepare('SELECT state FROM deletion_receipts WHERE sub_hash = ?')
        .get(hash) as { state: string } | undefined;
      expect(row?.state).toBe('scheduled');
    });

    it('公开回执按来源 IP 限流，超过 60 次 429', async () => {
      const ip = '198.51.100.77';
      const path = `/v1/behavior/deletion/${'c'.repeat(64)}`;
      for (let i = 0; i < 60; i += 1) {
        const res = await app.request(path, { headers: { 'cf-connecting-ip': ip } }, env as never);
        expect(res.status).toBe(404);
      }
      const limited = await app.request(path, { headers: { 'cf-connecting-ip': ip } }, env as never);
      expect(limited.status).toBe(429);
    });
  });

  describe('行动合同：SayIt 托付', () => {
    it('接受为 parked；同一幂等键重试只有一个事项、一条事件', async () => {
      const first = await call('/v1/handoffs', handoffWriteToken, { method: 'POST', body: JSON.stringify(handoffBody()) });
      expect(first.status).toBe(200);
      const receipt = (await first.json()) as {
        schema_version: string;
        item_id: string;
        state: string;
        source_product: string;
        source_item_id: string;
        source_revision: number;
        revision: number;
        tombstone: boolean;
      };
      expect(receipt).toMatchObject({
        schema_version: 'jellit.action.v1',
        state: 'parked',
        source_product: 'sayit',
        source_item_id: 'record-42',
        source_revision: 1,
        tombstone: false,
      });
      expect(store.getItem(receipt.item_id)?.status).toBe('parked');
      expect(count(db, 'items')).toBe(1);
      expect(count(db, 'behavior_events')).toBe(1);
      expect(count(db, 'source_links')).toBe(1);

      const replay = await call('/v1/handoffs', handoffWriteToken, { method: 'POST', body: JSON.stringify(handoffBody()) });
      expect(await replay.json()).toEqual(receipt);
      expect(count(db, 'items')).toBe(1);
      expect(count(db, 'behavior_events')).toBe(1);
      expect(count(db, 'source_links')).toBe(1);
    });

    it('隐私删除在相同/更旧/省略 source_revision 时都能删除，不因单调检查 409', async () => {
      const cases = [
        { source: 'record-equal', create: 1, delete: 1, key: 'delete-equal' },
        { source: 'record-lower', create: 3, delete: 1, key: 'delete-lower' },
        { source: 'record-omit', create: 2, delete: undefined, key: 'delete-omit' },
      ];
      for (const item of cases) {
        const created = (await (
          await call('/v1/handoffs', handoffWriteToken, {
            method: 'POST',
            body: JSON.stringify(
              handoffBody({
                idempotency_key: `handoff-${item.source}`,
                source_item_id: item.source,
                source_revision: item.create,
              }),
            ),
          })
        ).json()) as { item_id: string };

        const body: Record<string, unknown> = {
          schema_version: 'jellit.action.v1',
          idempotency_key: item.key,
          source_product: 'sayit',
          source_item_id: item.source,
        };
        if (item.delete !== undefined) body.source_revision = item.delete;
        const deleted = await call('/v1/handoffs/delete', handoffWriteToken, {
          method: 'POST',
          body: JSON.stringify(body),
        });
        expect(deleted.status).toBe(200);
        expect((await deleted.json()) as { state: string }).toMatchObject({ state: 'deleted', tombstone: true });
        expect(store.getItem(created.item_id)).toBeNull();

        const replay = await call('/v1/handoffs/delete', handoffWriteToken, {
          method: 'POST',
          body: JSON.stringify(body),
        });
        expect(replay.status).toBe(200);
      }
    });

    it('隐私删除后的来源墓碑不能被 restoreItem / revertAction 复活', async () => {
      const created = (await (
        await call('/v1/handoffs', handoffWriteToken, { method: 'POST', body: JSON.stringify(handoffBody()) })
      ).json()) as { item_id: string };
      const snapshot = store.getItem(created.item_id)!;
      const actionId = store.recordAction({
        tool: 'items_delete',
        args: { id: created.item_id, confirm: true },
        before: snapshot,
        after: { deleted: true, id: created.item_id },
      });

      store.deleteItem({ eventId: 'evt-delete-before-privacy', itemId: created.item_id });
      store.privacyDeleteHandoff({
        idempotencyKey: 'evt-privacy-delete-restore',
        sourceProduct: 'sayit',
        sourceItemId: 'record-42',
        sourceRevision: 1,
      });

      expect(() => store.restoreItem(snapshot)).toThrow(ConflictError);
      const undone = await revertAction(store as unknown as UserData, actionId);
      expect(undone).toMatchObject({ ok: false, tool: 'items_delete' });
      expect(undone.message).toMatch(/deleted|refused/);
      expect(store.getItem(created.item_id)).toBeNull();
      expect(count(db, 'items')).toBe(0);
    });

    it('来源新修订更新派生标题与期限，但只保留一个事项和稳定来源 ID', async () => {
      const first = await call('/v1/handoffs', handoffWriteToken, { method: 'POST', body: JSON.stringify(handoffBody()) });
      const created = (await first.json()) as { item_id: string; revision: number };

      const updated = await call('/v1/handoffs', handoffWriteToken, {
        method: 'POST',
        body: JSON.stringify(
          handoffBody({
            idempotency_key: 'sayit-handoff-2',
            source_revision: 2,
            derived: { title: '下下周前退掉这双鞋', due_at: '2026-12-18T00:00:00.000Z', category: 'chore' },
          }),
        ),
      });
      expect(updated.status).toBe(200);
      const receipt = (await updated.json()) as { item_id: string; revision: number; source_revision: number; state: string };
      expect(receipt.item_id).toBe(created.item_id);
      expect(receipt.source_revision).toBe(2);
      expect(receipt.revision).toBeGreaterThan(created.revision);
      expect(store.getItem(created.item_id)?.title).toBe('下下周前退掉这双鞋');
      expect(store.getItem(created.item_id)?.due_at).toBe('2026-12-18T00:00:00.000Z');
      expect(store.getItem(created.item_id)?.category).toBe('chore');
      expect(count(db, 'items')).toBe(1);
      expect(count(db, 'behavior_events')).toBe(2);
      const link = db.prepare('SELECT source_type, source_id, source_revision FROM source_links').get() as {
        source_type: string;
        source_id: string;
        source_revision: number;
      };
      expect(link).toEqual({ source_type: 'sayit', source_id: 'record-42', source_revision: 2 });
    });

    it('用户改过的标题不被来源修订覆盖，未改的期限仍更新', async () => {
      const first = await call('/v1/handoffs', handoffWriteToken, { method: 'POST', body: JSON.stringify(handoffBody()) });
      const created = (await first.json()) as { item_id: string };

      const edited = await call(`/v1/items/${created.item_id}`, itemsToken, {
        method: 'PATCH',
        body: JSON.stringify({ title: '我自己改的标题', category: 'study' }),
      });
      expect(edited.status).toBe(200);

      const updated = await call('/v1/handoffs', handoffWriteToken, {
        method: 'POST',
        body: JSON.stringify(
          handoffBody({
            idempotency_key: 'sayit-handoff-3',
            source_revision: 3,
            derived: { title: '来源又想改标题', due_at: '2026-12-25T00:00:00.000Z', category: 'life' },
          }),
        ),
      });
      expect(updated.status).toBe(200);
      const item = store.getItem(created.item_id)!;
      expect(item.title).toBe('我自己改的标题');
      expect(item.category).toBe('study');
      expect(item.due_at).toBe('2026-12-25T00:00:00.000Z');
    });

    it('done / abandoned / muted 不因来源修订复活', async () => {
      const doneRes = await call('/v1/handoffs', handoffWriteToken, {
        method: 'POST',
        body: JSON.stringify(handoffBody({ idempotency_key: 'handoff-done', source_item_id: 'record-done' })),
      });
      const done = (await doneRes.json()) as { item_id: string };
      store.decide({ eventId: 'evt-done-decision', itemId: done.item_id, decision: 'now' });
      const eventsAfterDone = count(db, 'behavior_events');

      const doneRevision = await call('/v1/handoffs', handoffWriteToken, {
        method: 'POST',
        body: JSON.stringify(
          handoffBody({
            idempotency_key: 'handoff-done-2',
            source_item_id: 'record-done',
            source_revision: 2,
            derived: { title: '想复活', due_at: null, category: 'life' },
          }),
        ),
      });
      expect(doneRevision.status).toBe(200);
      expect(((await doneRevision.json()) as { state: string }).state).toBe('done');
      expect(store.getItem(done.item_id)?.status).toBe('done');
      expect(count(db, 'behavior_events')).toBe(eventsAfterDone);

      const mutedRes = await call('/v1/handoffs', handoffWriteToken, {
        method: 'POST',
        body: JSON.stringify(handoffBody({ idempotency_key: 'handoff-muted', source_item_id: 'record-muted' })),
      });
      const muted = (await mutedRes.json()) as { item_id: string };
      const mute = await call(`/v1/items/${muted.item_id}`, itemsToken, {
        method: 'PATCH',
        body: JSON.stringify({ muted: true }),
      });
      expect(mute.status).toBe(200);
      const beforeMutedRevision = store.getItem(muted.item_id)!;

      const mutedRevision = await call('/v1/handoffs', handoffWriteToken, {
        method: 'POST',
        body: JSON.stringify(
          handoffBody({
            idempotency_key: 'handoff-muted-2',
            source_item_id: 'record-muted',
            source_revision: 2,
            derived: { title: '来源新标题', due_at: '2027-01-01T00:00:00.000Z', category: 'life' },
          }),
        ),
      });
      expect(mutedRevision.status).toBe(200);
      expect(((await mutedRevision.json()) as { state: string }).state).toBe('muted');
      const afterMutedRevision = store.getItem(muted.item_id)!;
      expect(afterMutedRevision.muted_at).toBeTruthy();
      expect(afterMutedRevision.title).toBe(beforeMutedRevision.title);
      expect(afterMutedRevision.due_at).toBe(beforeMutedRevision.due_at);
    });

    it('来源取消停止未来窗口与已计划提醒，同一幂等键重放不重复写事件', async () => {
      const created = (await (
        await call('/v1/handoffs', handoffWriteToken, { method: 'POST', body: JSON.stringify(handoffBody()) })
      ).json()) as { item_id: string };
      const opened = store.openWindow({
        eventId: 'evt-action-window',
        itemId: created.item_id,
        windowStart: '2026-12-02T09:00:00.000Z',
        windowEnd: '2026-12-02T11:00:00.000Z',
        reasonCode: 'manual_window',
        reasonText: '现在顺手',
      });
      const nudge = store.createNudge({
        eventId: 'evt-action-nudge',
        itemId: created.item_id,
        windowId: opened.window!.id,
        channel: 'push',
        title: '提醒',
        body: '正文',
        options: [{ code: 'later', label: '晚点', actionType: 'none' }],
      });
      const eventsBefore = count(db, 'behavior_events');

      const cancelBody = {
        schema_version: 'jellit.action.v1',
        idempotency_key: 'sayit-cancel-1',
        source_product: 'sayit',
        source_item_id: 'record-42',
        source_revision: 2,
      };
      const cancelled = await call('/v1/handoffs/cancel', handoffWriteToken, {
        method: 'POST',
        body: JSON.stringify(cancelBody),
      });
      expect(cancelled.status).toBe(200);
      expect(((await cancelled.json()) as { receipt: { state: string } }).receipt.state).toBe('cancelled');
      expect(store.getItem(created.item_id)?.status).toBe('cancelled');
      expect(
        (db.prepare('SELECT status FROM windows WHERE id = ?').get(opened.window!.id) as { status: string }).status,
      ).toBe('cancelled');
      expect((db.prepare('SELECT status FROM nudges WHERE id = ?').get(nudge.nudgeId) as { status: string }).status).toBe(
        'cancelled',
      );
      const eventsAfterCancel = count(db, 'behavior_events');
      expect(eventsAfterCancel).toBe(eventsBefore + 1);

      const replay = await call('/v1/handoffs/cancel', handoffWriteToken, {
        method: 'POST',
        body: JSON.stringify(cancelBody),
      });
      expect(replay.status).toBe(200);
      expect(count(db, 'behavior_events')).toBe(eventsAfterCancel);
    });

    it('来源隐私删除清除派生正文与来源绑定，保留回执墓碑', async () => {
      const created = (await (
        await call('/v1/handoffs', handoffWriteToken, { method: 'POST', body: JSON.stringify(handoffBody()) })
      ).json()) as { item_id: string };
      const title = '退掉这双鞋';
      const opened = store.openWindow({
        eventId: 'evt-privacy-window',
        itemId: created.item_id,
        windowStart: '2026-12-02T09:00:00.000Z',
        windowEnd: '2026-12-02T11:00:00.000Z',
        reasonCode: 'manual_window',
        reasonText: '现在顺手',
      });
      store.createNudge({
        eventId: 'evt-privacy-nudge',
        itemId: created.item_id,
        windowId: opened.window!.id,
        channel: 'push',
        title: '提醒',
        body: '正文',
        options: [{ code: 'later', label: '晚点', actionType: 'none' }],
      });

      const deleted = await call('/v1/handoffs/delete', handoffWriteToken, {
        method: 'POST',
        body: JSON.stringify({
          schema_version: 'jellit.action.v1',
          idempotency_key: 'sayit-privacy-delete-1',
          source_product: 'sayit',
          source_item_id: 'record-42',
          source_revision: 2,
        }),
      });
      expect(deleted.status).toBe(200);
      expect((await deleted.json()) as Record<string, unknown>).toMatchObject({
        source_product: 'sayit',
        source_item_id: 'record-42',
        state: 'deleted',
        tombstone: true,
      });

      expect(store.getItem(created.item_id)).toBeNull();
      expect(count(db, 'items')).toBe(0);
      expect(count(db, 'source_links')).toBe(0);
      expect(count(db, 'windows')).toBe(0);
      expect(count(db, 'nudges')).toBe(0);
      const metaRows = db.prepare("SELECT key, value FROM meta WHERE key LIKE 'handoff.%'").all() as {
        key: string;
        value: string;
      }[];
      expect(metaRows.some((row) => row.value.includes(title))).toBe(false);
      expect(metaRows.every((row) => !row.key.startsWith('handoff.item:'))).toBe(true);

      const events = db
        .prepare('SELECT payload, tombstone FROM behavior_events WHERE kind = ?')
        .all('item.source_deleted') as { payload: string | null; tombstone: number }[];
      expect(events).toHaveLength(1);
      expect(events[0]).toEqual({ payload: null, tombstone: 1 });

      const receipt = await call('/v1/handoffs/sayit/record-42', handoffReadToken);
      expect(receipt.status).toBe(200);
      expect(await receipt.json()).toMatchObject({ source_product: 'sayit', source_item_id: 'record-42', state: 'deleted', tombstone: true });

      const eventsBeforeReplay = count(db, 'behavior_events');
      const replay = await call('/v1/handoffs/delete', handoffWriteToken, {
        method: 'POST',
        body: JSON.stringify({
          schema_version: 'jellit.action.v1',
          idempotency_key: 'sayit-privacy-delete-1',
          source_product: 'sayit',
          source_item_id: 'record-42',
          source_revision: 2,
        }),
      });
      expect(replay.status).toBe(200);
      expect(count(db, 'behavior_events')).toBe(eventsBeforeReplay);

      const laterRevision = await call('/v1/handoffs', handoffWriteToken, {
        method: 'POST',
        body: JSON.stringify(handoffBody({ idempotency_key: 'sayit-after-delete', source_revision: 3 })),
      });
      expect(laterRevision.status).toBe(200);
      expect(((await laterRevision.json()) as { state: string }).state).toBe('deleted');
      expect(count(db, 'items')).toBe(0);
    });

    it('回执投影稳定；事项删除后回执变成墓碑，仍保留来源 ID', async () => {
      const created = (await (
        await call('/v1/handoffs', handoffWriteToken, { method: 'POST', body: JSON.stringify(handoffBody()) })
      ).json()) as { item_id: string };

      const read = await call('/v1/handoffs/sayit/record-42', handoffReadToken);
      expect(read.status).toBe(200);
      const receipt = (await read.json()) as Record<string, unknown>;
      expect(Object.keys(receipt).sort()).toEqual(
        [
          'item_id',
          'revision',
          'schema_version',
          'source_item_id',
          'source_product',
          'source_revision',
          'state',
          'tombstone',
          'updated_at',
        ].sort(),
      );
      expect(receipt).toMatchObject({
        source_product: 'sayit',
        source_item_id: 'record-42',
        source_revision: 1,
        state: 'parked',
        tombstone: false,
      });

      store.deleteItem({ eventId: 'evt-action-delete', itemId: created.item_id });
      const tomb = await call('/v1/handoffs/sayit/record-42', handoffReadToken);
      expect(tomb.status).toBe(200);
      const tombBody = (await tomb.json()) as Record<string, unknown>;
      expect(tombBody).toMatchObject({
        source_product: 'sayit',
        source_item_id: 'record-42',
        state: 'deleted',
        tombstone: true,
      });
      expect(JSON.stringify(tombBody)).not.toContain('退掉这双鞋');
    });

    it('来源修订不覆盖终态，也不写入第二份行动真相（无 issuer 映射）', async () => {
      const created = (await (
        await call('/v1/handoffs', handoffWriteToken, { method: 'POST', body: JSON.stringify(handoffBody()) })
      ).json()) as { item_id: string };
      store.decide({ eventId: 'evt-terminal-decide', itemId: created.item_id, decision: 'drop' });

      const stale = await call('/v1/handoffs', handoffWriteToken, {
        method: 'POST',
        body: JSON.stringify(handoffBody({ idempotency_key: 'handoff-stale', source_revision: 2 })),
      });
      expect(stale.status).toBe(200);
      expect(((await stale.json()) as { state: string }).state).toBe('abandoned');
      expect(store.getItem(created.item_id)?.status).toBe('abandoned');
      expect(count(db, 'items')).toBe(1);

      const linkJson = JSON.stringify(db.prepare('SELECT * FROM source_links').get());
      expect(linkJson).not.toContain(SUB);
      expect(linkJson).not.toContain('issuer');
      const receipt = await call('/v1/handoffs/sayit/record-42', handoffReadToken);
      expect(JSON.stringify(await receipt.json())).not.toContain(SUB);
    });
  });
});
