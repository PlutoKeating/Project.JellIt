// 账号删除：CausallyID 用 secevent+jwt（account-purged、ES256）推送到 POST /api/auth/events。
// 校验失败一律 400 且不删除任何东西；校验通过才写 deleted_subs（sub 的 sha256），之后该 sub 的请求 410。
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { makeApp } from '../src/app';
import type { Env } from '../src/config';

const CLIENT_IDS = ['jellit-app', 'jellit-web'];
const ACCOUNT_PURGED = 'https://schemas.openid.net/secevent/risc/event-type/account-purged';

/** 只实现 deleted_subs 的两条语句，够路由与 410 路径使用。 */
class FakeD1 {
  rows = new Map<string, number>();
  statements: string[] = [];

  prepare(sql: string) {
    return {
      bind: (...args: unknown[]) => ({
        first: async <T = unknown>(): Promise<T | null> =>
          sql.trimStart().startsWith('SELECT') && this.rows.has(String(args[0])) ? ({ x: 1 } as T) : null,
        run: async () => {
          this.statements.push(sql);
          if (sql.includes('INSERT OR IGNORE INTO deleted_subs')) {
            if (!this.rows.has(String(args[0]))) this.rows.set(String(args[0]), Number(args[1]));
          }
          return { success: true, meta: { changes: 1 } };
        },
      }),
    };
  }
}

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

describe('POST /auth/events（CausallyID 账号删除）', () => {
  let server: Server;
  let issuer: string;
  let eventKey: CryptoKey;
  let otherEventKey: CryptoKey;
  let accessKey: CryptoKey;

  const signEvent = async (
    claims: Record<string, unknown>,
    options: { iss?: string; typ?: string; aud?: string; key?: CryptoKey } = {},
  ): Promise<string> => {
    const jwt = new SignJWT(claims).setProtectedHeader({
      alg: 'ES256',
      typ: options.typ ?? 'secevent+jwt',
      kid: 'event',
    });
    return jwt
      .setIssuer(options.iss ?? `${issuer}/`)
      .setAudience(options.aud ?? 'jellit-app')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(options.key ?? eventKey);
  };

  const eventClaims = (sub: string, jti = 'event-1') => ({
    jti,
    events: {
      [ACCOUNT_PURGED]: {
        subject: { subject_type: 'iss-sub', iss: issuer, sub },
      },
    },
  });

  const signAccess = (sub: string) =>
    new SignJWT({ sub, client_id: 'jellit-app', scp: ['jellit.items.read', 'jellit.items.write'] })
      .setProtectedHeader({ alg: 'RS256', kid: 'access' })
      .setIssuer(`${issuer}/`)
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(accessKey);

  const makeEnv = (db: FakeD1): Env =>
    ({ CAUSALLY_ISSUER: issuer, CAUSALLY_CLIENT_IDS: CLIENT_IDS.join(','), DB: db } as unknown as Env);

  const post = (env: Env, body: string) =>
    makeApp(env).request('/api/auth/events', {
      method: 'POST',
      headers: { 'Content-Type': 'application/secevent+jwt' },
      body,
    }, env);

  beforeAll(async () => {
    const access = await generateKeyPair('RS256');
    accessKey = access.privateKey;
    const event = await generateKeyPair('ES256');
    eventKey = event.privateKey;
    otherEventKey = (await generateKeyPair('ES256')).privateKey;
    const accessJwks = JSON.stringify({
      keys: [{ ...(await exportJWK(access.publicKey)), kid: 'access', alg: 'RS256', use: 'sig' }],
    });
    const eventJwks = JSON.stringify({
      keys: [{ ...(await exportJWK(event.publicKey)), kid: 'event', alg: 'ES256', use: 'sig' }],
    });
    server = createServer((req, res) => {
      if (req.url === '/.well-known/openid-configuration') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ issuer: `${issuer}/`, jwks_uri: `${issuer}/.well-known/jwks.json` }));
        return;
      }
      if (req.url === '/.well-known/jwks.json') {
        res.setHeader('Content-Type', 'application/json');
        res.end(accessJwks);
        return;
      }
      if (req.url === '/security-events/jwks.json') {
        res.setHeader('Content-Type', 'application/json');
        res.end(eventJwks);
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  let db: FakeD1;
  let env: Env;
  beforeEach(() => {
    db = new FakeD1();
    env = makeEnv(db);
  });

  it('typ 不是 secevent+jwt：400，零删除', async () => {
    const res = await post(env, await signEvent(eventClaims('user-1'), { typ: 'JWT' }));
    expect(res.status).toBe(400);
    expect(db.statements).toEqual([]);
  });

  it('受众不是登记过的客户端：400，零删除', async () => {
    const res = await post(env, await signEvent(eventClaims('user-1'), { aud: 'jellit-other' }));
    expect(res.status).toBe(400);
    expect(db.statements).toEqual([]);
  });

  it('旧 PlutoKeating issuer：400，零删除', async () => {
    const res = await post(env, await signEvent(eventClaims('user-1'), { iss: 'https://id.plutokeating.beer/' }));
    expect(res.status).toBe(400);
    expect(db.statements).toEqual([]);
  });

  it('签名不是登记的那把 ES256 公钥：400，零删除', async () => {
    const res = await post(env, await signEvent(eventClaims('user-1'), { key: otherEventKey }));
    expect(res.status).toBe(400);
    expect(db.statements).toEqual([]);
  });

  it('普通访问令牌不能当删除事件：400，零删除', async () => {
    const res = await post(env, await signAccess('user-1'));
    expect(res.status).toBe(400);
    expect(db.statements).toEqual([]);
  });

  it('有效事件：202 后才写 deleted_subs（存 sub 的 sha256，不存原 sub），随后请求 410', async () => {
    const res = await post(env, await signEvent(eventClaims('user-1')));
    expect(res.status).toBe(202);
    expect(db.rows.has(sha256('user-1'))).toBe(true);
    expect(db.rows.has('user-1')).toBe(false);

    const deleted = await makeApp(env).request(
      '/v1/now',
      { headers: { Authorization: `Bearer ${await signAccess('user-1')}` } },
      env,
    );
    expect(deleted.status).toBe(410);
  });

  it('生产回调路径是 /api/auth/events，旧路径不挂载', async () => {
    const old = await makeApp(env).request('/auth/events', {
      method: 'POST',
      headers: { 'Content-Type': 'application/secevent+jwt' },
      body: await signEvent(eventClaims('user-3')),
    }, env);
    expect(old.status).toBe(404);
  });

  it('wrangler 让 Worker 先处理 /api/*（否则静态 SPA 会吞掉删除回调）', () => {
    const toml = readFileSync('wrangler.toml', 'utf8');
    expect(toml).toMatch(/run_worker_first = \[[^\]]*"\/api\/\*"/);
  });

  it('同一事件重放：仍 202，只留一条删除标记', async () => {
    const event = await signEvent(eventClaims('user-2', 'event-replay'));
    expect((await post(env, event)).status).toBe(202);
    expect((await post(env, event)).status).toBe(202);
    expect(db.rows.size).toBe(1);
    expect(db.rows.has(sha256('user-2'))).toBe(true);
  });
});
