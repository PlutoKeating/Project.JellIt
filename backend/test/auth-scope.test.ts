// CausallyID 访问令牌：issuer 由运行时配置，受众限定 jellit-app/jellit-web，
// 权限按 scope 映射（读 jellit.items.read，写 jellit.items.write）。
// 假的账号服务同时提供发现文档与 JWKS，令牌形状照 CausallyID 的 JWT 访问令牌。
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Hono } from 'hono';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import type { Env } from '../src/config';
import { requireAuth, verifyJwt, type Need } from '../src/lib/auth';

const CLIENT_IDS = ['jellit-app', 'jellit-web'];

describe('CausallyID 访问令牌', () => {
  let server: Server;
  let issuer: string;
  let signKey: CryptoKey;
  let env: Env;

  const sign = (claims: Record<string, unknown>, iss = `${issuer}/`) =>
    new SignJWT(claims)
      .setProtectedHeader({ alg: 'RS256', kid: 'access' })
      .setIssuer(iss)
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(signKey);

  const verify = (token: string, need: Need = 'read') =>
    verifyJwt(token, { issuer, clientIds: CLIENT_IDS, need });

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
    env = { CAUSALLY_ISSUER: issuer, CAUSALLY_CLIENT_IDS: CLIENT_IDS.join(',') } as Env;
  });
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  it('jellit-app 的令牌（读写两项 scope）：读、写都通过，返回 sub', async () => {
    const token = await sign({
      sub: 'user-123',
      client_id: 'jellit-app',
      scp: ['openid', 'jellit.items.read', 'jellit.items.write'],
    });
    await expect(verify(token, 'read')).resolves.toBe('user-123');
    await expect(verify(token, 'write')).resolves.toBe('user-123');
  });

  it('jellit-web 只有读权限：读通过，写拒绝', async () => {
    const token = await sign({
      sub: 'user-123',
      client_id: 'jellit-web',
      scope: 'openid jellit.items.read',
    });
    await expect(verify(token, 'read')).resolves.toBe('user-123');
    await expect(verify(token, 'write')).rejects.toThrow(/jellit\.items\.write/);
  });

  it('缺 jellit.items scope 的令牌拒绝', async () => {
    const token = await sign({ sub: 'u', client_id: 'jellit-app', scp: ['openid', 'email'] });
    await expect(verify(token, 'read')).rejects.toThrow(/jellit\.items\.read/);
  });

  it('旧 PlutoKeating issuer 的令牌拒绝（即使签名有效）', async () => {
    const token = await sign(
      { sub: 'u', client_id: 'jellit-app', scp: ['jellit.items.read'] },
      'https://id.plutokeating.beer/',
    );
    await expect(verify(token, 'read')).rejects.toThrow();
  });

  it('未知受众/客户端的令牌拒绝', async () => {
    await expect(
      verify(await sign({ sub: 'u', aud: 'jellit-other', client_id: 'jellit-other', scp: ['jellit.items.read'] })),
    ).rejects.toThrow(/受众|客户端/);
    await expect(verify(await sign({ sub: 'u', scp: ['jellit.items.read'] }))).rejects.toThrow(/客户端/);
  });

  it('乱写的令牌拒绝', async () => {
    await expect(verify('not-a-jwt')).rejects.toThrow();
  });

  describe('requireAuth 中间件', () => {
    const app = () => {
      const h = new Hono<{ Bindings: Env; Variables: { userId: string } }>();
      h.use('*', requireAuth);
      h.get('/', (c) => c.text(c.get('userId')));
      return h;
    };
    const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

    it('有效令牌通过并写入 userId', async () => {
      const token = await sign({ sub: 'user-1', client_id: 'jellit-app', scp: ['jellit.items.read'] });
      const res = await app().request('/', { headers: auth(token) }, env);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe('user-1');
    });

    it('无令牌 401', async () => {
      const res = await app().request('/', {}, env);
      expect(res.status).toBe(401);
    });

    it('签名有效但缺读权限 403', async () => {
      const token = await sign({ sub: 'user-1', client_id: 'jellit-app', scp: ['jellit.items.write'] });
      const res = await app().request('/', { headers: auth(token) }, env);
      expect(res.status).toBe(403);
    });

    it('旧 issuer 401', async () => {
      const token = await sign(
        { sub: 'user-1', client_id: 'jellit-app', scp: ['jellit.items.read'] },
        'https://id.plutokeating.beer/',
      );
      const res = await app().request('/', { headers: auth(token) }, env);
      expect(res.status).toBe(401);
    });

    it('生产环境缺 DB：已认证请求 503，不静默跳过墓碑', async () => {
      const token = await sign({ sub: 'user-1', client_id: 'jellit-app', scp: ['jellit.items.read'] });
      const res = await app().request('/', { headers: auth(token) }, { ...env, APP_ENV: 'production' } as Env);
      expect(res.status).toBe(503);
    });

    it('DB 已绑定但 deleted_subs 表缺失：503，不落到 500', async () => {
      const token = await sign({ sub: 'user-1', client_id: 'jellit-app', scp: ['jellit.items.read'] });
      const missingTable = {
        prepare: () => {
          throw new Error('D1_ERROR: no such table: deleted_subs: SQLITE_ERROR');
        },
      } as unknown as D1Database;
      const res = await app().request(
        '/',
        { headers: auth(token) },
        { ...env, APP_ENV: 'production', DB: missingTable } as Env,
      );
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ detail: 'deletion state unavailable' });
    });
  });
});
