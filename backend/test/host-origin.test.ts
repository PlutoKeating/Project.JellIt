// Host 与 CORS 是两道独立边界：
// - Host 由 ALLOWED_HOSTS 控制；jellit 是切流目标，切流前当前线上是 jnify，过渡期两者都接受。
// - localhost / 127.0.0.1 仅在 APP_ENV != production 放行。
// - Host 解析按 host[:port] 精确匹配，不走 URL 归一化（userinfo 不能伪装成允许的 Host）。
// - CORS 继续只放行配置的浏览器 Origin；Host 通过不代表任意网页能跨域读响应。
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { makeApp } from '../src/app';
import type { Env } from '../src/config';

/** 直接读 wrangler.toml 的 [vars]，让测试覆盖真实生产配置，而不是手抄一份。 */
function wranglerVars(): Record<string, string> {
  const toml = readFileSync('wrangler.toml', 'utf8');
  const vars: Record<string, string> = {};
  for (const match of toml.matchAll(/^([A-Z0-9_]+) = "(.*)"$/gm)) vars[match[1]] = match[2];
  return vars;
}

const ORIGIN = 'https://jellit.plutokeating.beer';
const LIVE_ORIGIN = 'https://jnify.plutokeating.beer';
const wrangler = wranglerVars();
const production = { ...wrangler } as unknown as Env;
const development = {
  ...wrangler,
  APP_ENV: 'development',
  CORS_ORIGINS: 'http://localhost:5173',
} as unknown as Env;

const call = (env: Env, url: string, init: RequestInit = {}) => makeApp(env).request(url, init, env);

describe('Host allowlist', () => {
  it('wrangler.toml 的生产配置同时接受 jnify（当前线上）与 jellit（切流目标）', async () => {
    expect(wrangler.APP_ENV).toBe('production');
    expect(wrangler.ALLOWED_HOSTS).toBe('jnify.plutokeating.beer,jellit.plutokeating.beer');
    expect((await call(production, 'https://jnify.plutokeating.beer/health')).status).toBe(200);
    expect((await call(production, 'https://jellit.plutokeating.beer/health')).status).toBe(200);
  });

  it('未配置 ALLOWED_HOSTS 时默认也接受当前线上 jnify 与切流目标 jellit', async () => {
    const defaults = { APP_ENV: 'production' } as unknown as Env;
    expect((await call(defaults, 'https://jnify.plutokeating.beer/health')).status).toBe(200);
    expect((await call(defaults, 'https://jellit.plutokeating.beer/health')).status).toBe(200);
  });

  it('wrangler.toml 的生产配置拒绝 localhost / 127.0.0.1（防止本地开发误用 production）', async () => {
    expect((await call(production, 'http://localhost:8787/health')).status).toBe(403);
    expect((await call(production, 'http://127.0.0.1:8787/health')).status).toBe(403);
  });

  it('开发环境放行 localhost / 127.0.0.1', async () => {
    expect((await call(development, 'http://localhost:8787/health')).status).toBe(200);
    expect((await call(development, 'http://127.0.0.1:8787/health')).status).toBe(200);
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

  it('host[:port] 精确解析：带端口的允许 Host 放行，userinfo 伪装被拒绝', async () => {
    expect((await call(production, 'https://jellit.plutokeating.beer/health', {
      headers: { Host: 'jellit.plutokeating.beer:443' },
    })).status).toBe(200);
    expect((await call(production, 'https://jellit.plutokeating.beer/health', {
      headers: { Host: 'evil:80@jellit.plutokeating.beer' },
    })).status).toBe(403);
    expect((await call(production, 'https://jellit.plutokeating.beer/health', {
      headers: { Host: 'jellit.plutokeating.beer:99999' },
    })).status).toBe(403);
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

  it('放行配置的来源（切流目标 jellit）', async () => {
    const res = await preflight(production, ORIGIN);
    expect(res.headers.get('access-control-allow-origin')).toBe(ORIGIN);
  });

  it('切流前也放行当前线上 jnify 来源', async () => {
    const res = await preflight(production, LIVE_ORIGIN);
    expect(res.headers.get('access-control-allow-origin')).toBe(LIVE_ORIGIN);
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
