// Task 8：空白环境验收。
// 新 DO/D1/R2 只包含 schema 与空状态；CausallyID 鉴权可用；旧数据服务未参与；
// 无效 secevent 不会留下删除任务。
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { makeApp } from '../../src/app';
import type { Env } from '../../src/config';
import { dumpIsEmpty } from '../../src/do/dump';
import { createLocalHubBinding } from '../helpers/local-hub';
import { MemoryBucket } from '../helpers/memory-r2';
import { openMigratedD1 } from '../helpers/sqlite-d1';

const SUB = 'user-task8-blank';

let closers: (() => void)[] = [];
afterEach(() => {
  for (const close of closers) close();
  closers = [];
});

function count(sqlite: ReturnType<typeof openMigratedD1>['sqlite'], table: string): number {
  return Number((sqlite.prepare(`SELECT count(*) AS c FROM ${table}`).get() as { c: number }).c);
}

describe('空白环境', () => {
  let server: Server;
  let issuer: string;
  let privateKey: CryptoKey;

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
  });

  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  it('全新 DO/D1/R2 为空，鉴权可用，旧数据不参与', async () => {
    const { sqlite, d1 } = openMigratedD1();
    const bucket = new MemoryBucket();
    const binding = createLocalHubBinding();
    closers.push(() => {
      binding.close();
      sqlite.close();
    });
    const env = {
      CAUSALLY_ISSUER: issuer,
      CAUSALLY_CLIENT_IDS: 'jellit-app,jellit-web',
      USER_HUB: binding.binding,
      DB: d1 as unknown as D1Database,
      JELLIT_OBJECTS: bucket as unknown as R2Bucket,
      APP_ENV: 'development',
    } as unknown as Env;
    const app = makeApp(env);
    const token = await new SignJWT({ sub: SUB, client_id: 'jellit-app', scp: ['jellit.items.read'] })
      .setProtectedHeader({ alg: 'RS256', kid: 'access' })
      .setIssuer(`${issuer}/`)
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(privateKey);

    for (const table of [
      'accounts',
      'devices',
      'due_windows',
      'object_index',
      'usage_log',
      'deleted_subs',
      'pending_deletions',
      'deletion_receipts',
      'account_deletion_barriers',
    ]) {
      expect(count(sqlite, table), table).toBe(0);
    }
    const dump = await binding.hubFor(SUB).exportDump();
    expect(dump.tables.behavior_cursors).toEqual([
      expect.objectContaining({ id: 1, head_cursor: 0, oldest_cursor: 1 }),
    ]);
    expect(dump.tables.items).toHaveLength(0);
    expect(dump.tables.behavior_events).toHaveLength(0);
    expect(dump.tables.agent_memories).toHaveLength(0);
    expect(dumpIsEmpty({ ...dump, tables: { ...dump.tables, behavior_cursors: [] } })).toBe(true);
    expect(bucket.objects.size).toBe(0);
    expect(env.JNIFY_DATA_URL).toBeUndefined();

    const items = await app.request('/v1/items', { headers: { Authorization: `Bearer ${token}` } }, env);
    expect(items.status).toBe(200);
    expect(await items.json()).toEqual([]);

    const fixture = readFileSync(new URL('../fixtures/secevent.jwt', import.meta.url), 'utf8').trim();
    const rejected = await app.request(
      '/api/auth/events',
      { method: 'POST', headers: { 'Content-Type': 'application/secevent+jwt' }, body: fixture },
      env,
    );
    expect(rejected.status).toBe(400);
    expect(count(sqlite, 'deleted_subs')).toBe(0);
    expect(count(sqlite, 'pending_deletions')).toBe(0);
  });
});
