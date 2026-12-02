// Host 与 CORS 是两道独立边界：
// - Host 只允许 jellit.plutokeating.beer；localhost / 127.0.0.1 仅在非 production 放行。
// - CORS 继续只放行配置的浏览器 Origin；Host 通过不代表任意网页能跨域读响应。
import { describe, expect, it } from 'vitest';
import { makeApp } from '../src/app';
import type { Env } from '../src/config';

const ORIGIN = 'https://jellit.plutokeating.beer';
const production = { APP_ENV: 'production', CORS_ORIGINS: ORIGIN } as unknown as Env;
const development = { APP_ENV: 'development', CORS_ORIGINS: 'http://localhost:5173' } as unknown as Env;

const call = (env: Env, url: string, init: RequestInit = {}) => makeApp(env).request(url, init, env);

describe('Host allowlist', () => {
  it('生产环境只接受 jellit.plutokeating.beer', async () => {
    const res = await call(production, 'https://jellit.plutokeating.beer/health');
    expect(res.status).toBe(200);
  });

  it('生产环境拒绝其他 Host（含相似的子域/后缀）', async () => {
    for (const url of [
      'https://evil.example/health',
      'https://jellit.plutokeating.beer.evil.example/health',
      'https://staging.jellit.plutokeating.beer/health',
    ]) {
      const res = await call(production, url);
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ detail: 'host not allowed' });
    }
  });

  it('Host 头优先于 URL：生产环境伪造 Host 被拒绝', async () => {
    const res = await call(production, 'https://jellit.plutokeating.beer/health', {
      headers: { Host: 'evil.example' },
    });
    expect(res.status).toBe(403);
  });

  it('生产环境拒绝 localhost / 127.0.0.1', async () => {
    expect((await call(production, 'http://localhost:8787/health')).status).toBe(403);
    expect((await call(production, 'http://127.0.0.1:8787/health')).status).toBe(403);
  });

  it('非生产环境允许 localhost / 127.0.0.1（带端口也可）', async () => {
    expect((await call(development, 'http://localhost:8787/health')).status).toBe(200);
    expect((await call(development, 'http://127.0.0.1:8787/health')).status).toBe(200);
  });

  it('Host 检查覆盖所有路由（包括未挂载路径和 /api/auth/events）', async () => {
    expect((await call(production, 'https://evil.example/nope')).status).toBe(403);
    expect(
      (await call(production, 'https://evil.example/api/auth/events', {
        method: 'POST',
        body: 'event',
      })).status,
    ).toBe(403);
  });
});

describe('CORS 仍限制浏览器 Origin', () => {
  const preflight = (env: Env, origin: string) =>
    call(env, 'https://jellit.plutokeating.beer/v1/now', {
      method: 'OPTIONS',
      headers: {
        Origin: origin,
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'authorization',
      },
    });

  it('放行配置的来源', async () => {
    const res = await preflight(production, ORIGIN);
    expect(res.headers.get('access-control-allow-origin')).toBe(ORIGIN);
  });

  it('其他网页来源拿不到 CORS 放行头（即使 Host 合法）', async () => {
    const res = await preflight(production, 'https://evil.example');
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('开发环境只放行本地 Web 来源', async () => {
    const ok = await preflight(development, 'http://localhost:5173');
    expect(ok.headers.get('access-control-allow-origin')).toBe('http://localhost:5173');
    const blocked = await preflight(development, 'https://evil.example');
    expect(blocked.headers.get('access-control-allow-origin')).toBeNull();
  });
});
