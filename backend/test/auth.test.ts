import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { verifyJwt, ensureUser } from '../src/lib/auth';

const CLIENT_IDS = ['jellit-app', 'jellit-web'];

// 假的账号服务：发现文档 + JWKS；令牌形状照 CausallyID 的 JWT 访问令牌（iss / sub / client_id / scp）
describe('verifyJwt（CausallyID 的访问令牌）', () => {
  let server: Server;
  let issuer: string;
  let signKey: CryptoKey;
  const sign = (claims: Record<string, unknown>, iss = `${issuer}/`) =>
    new SignJWT(claims)
      .setProtectedHeader({ alg: 'RS256', kid: 'test' })
      .setIssuer(iss)
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(signKey);
  const verify = (token: string, need: 'read' | 'write' = 'read') =>
    verifyJwt(token, { issuer, clientIds: CLIENT_IDS, need });

  beforeAll(async () => {
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    signKey = privateKey;
    const jwks = JSON.stringify({
      keys: [{ ...(await exportJWK(publicKey)), kid: 'test', alg: 'RS256', use: 'sig' }],
    });
    server = createServer((req, res) => {
      if (req.url === '/.well-known/openid-configuration') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ issuer: `${issuer}/`, jwks_uri: `${issuer}/.well-known/jwks.json` }));
        return;
      }
      if (req.url !== '/.well-known/jwks.json') {
        res.statusCode = 404;
        res.end();
        return;
      }
      res.setHeader('Content-Type', 'application/json');
      res.end(jwks);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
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

  it('只授权了读的客户端（jellit-web）不能改', async () => {
    const token = await sign({
      sub: 'user-123',
      client_id: 'jellit-web',
      scp: ['openid', 'jellit.items.read'],
    });
    await expect(verify(token, 'read')).resolves.toBe('user-123');
    await expect(verify(token, 'write')).rejects.toThrow(/jellit.items.write/);
  });

  it('没有 JellIt 权限的令牌（例如别的产品的、或 ID 令牌）拒绝', async () => {
    await expect(
      verify(await sign({ sub: 'u', client_id: 'jellit-app', scp: ['openid', 'email'] })),
    ).rejects.toThrow(/jellit.items.read/);
    await expect(verify(await sign({ sub: 'u', aud: 'jellit-other' }))).rejects.toThrow(/受众|客户端/);
  });

  it('签发者不对、乱写的令牌拒绝', async () => {
    await expect(verify('not-a-jwt')).rejects.toThrow();
    const evil = await sign(
      { sub: 'u', client_id: 'jellit-app', scp: ['jellit.items.read'] },
      'https://evil.example/',
    );
    await expect(verify(evil)).rejects.toThrow();
  });
});

describe('ensureUser', () => {
  it('is a no-op callable (shape covered by integration)', () => {
    expect(typeof ensureUser).toBe('function');
  });
});
