import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { HTTPException } from 'hono/http-exception';
import type { Env } from './config';
import { DEFAULTS, num } from './config';
import { ensureUser, requireAuth } from './lib/auth';
import { slidingWindow } from './lib/rate-limit';
import { makeDb, type Db } from './db';
import { health } from './routes/health';
import { items } from './routes/items';
import { now } from './routes/now';
import { signals } from './routes/signals';
import { guardrails } from './routes/guardrails';
import { me } from './routes/me';
import { llm } from './routes/llm';
import { admin } from './routes/admin';
import { jennifer } from './routes/jennifer';
import { metrics } from './routes/metrics';
import { geo } from './routes/geo';
import { rhythm } from './routes/rhythm';
import { authEvents } from './routes/auth-events';

export type AppEnv = { Bindings: Env; Variables: { userId: string; db: Db } };

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1']);
const HOST_PORT = /^([a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)(?::(\d{1,5}))?$/;

function allowedHosts(raw: string | undefined): Set<string> {
  return new Set(
    (raw ?? DEFAULTS.ALLOWED_HOSTS)
      .split(',')
      .map((host) => host.trim().toLowerCase())
      .filter(Boolean),
  );
}

/**
 * 精确解析 host[:port]，不走 URL 归一化。
 * `evil:80@jellit.plutokeating.beer` 含 userinfo，直接判为非法，不能借 URL 解析变成允许的 Host。
 */
function hostnameOf(raw: string): string {
  const value = raw.trim().toLowerCase();
  const match = HOST_PORT.exec(value);
  if (!match) return '';
  const [, host, port] = match;
  if (host.includes('..') || host.length > 253) return '';
  if (port !== undefined) {
    const n = Number(port);
    if (!Number.isInteger(n) || n < 1 || n > 65535) return '';
  }
  return host;
}

function hostAllowed(host: string, appEnv: string | undefined, allowed: Set<string>): boolean {
  if (allowed.has(host)) return true;
  return (appEnv ?? DEFAULTS.APP_ENV) !== 'production' && LOCAL_HOSTS.has(host);
}

export function makeApp(env: Env): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const allowed = allowedHosts(env.ALLOWED_HOSTS);

  // 生产只认 ALLOWED_HOSTS（当前 jellit 主域 + 过渡期 jnify 别名）；workers.dev 已关闭。
  // localhost / 127.0.0.1 只在非生产放行，供 wrangler dev 与单测使用。
  app.use('*', async (c, next) => {
    const host = hostnameOf(c.req.header('host') ?? new URL(c.req.url).host);
    if (!hostAllowed(host, c.env?.APP_ENV, allowed)) return c.json({ detail: 'host not allowed' }, 403);
    await next();
  });

  app.use('*', cors({ origin: (env.CORS_ORIGINS ?? DEFAULTS.CORS_ORIGINS).split(',').map((s) => s.trim()) }));

  // 先鉴权（拿到 userId 再限流，按用户计；未鉴权不建连）
  app.use('/v1/*', requireAuth);
  app.use('/v1/*', async (c, next) => {
    const db = makeDb(env.JNIFY_DATA_URL, env.JNIFY_DATA_KEY); // jnify-data（PostgREST 写法的子集，标准 HTTPS）
    c.set('db', db);
    await ensureUser(db, c.get('userId')); // users 懒创建（upsert 幂等）
    const limit = num(env, 'RATE_LIMIT_PER_MINUTE');
    if (limit > 0) {
      const allow = slidingWindow(`${c.get('userId')}:${c.req.path}`, limit, 60_000);
      if (!allow()) return c.json({ detail: 'rate limit exceeded' }, 429);
    }
    await next();
  });

  app.onError((err, c) => {
    if (err instanceof HTTPException) return err.getResponse();
    console.error(err);
    return c.json({ detail: err instanceof SyntaxError ? 'invalid request body' : 'internal error' }, err instanceof SyntaxError ? 400 : 500);
  });
  app.notFound((c) => c.json({ detail: 'not found' }, 404));

  app.route('/', health);
  app.route('/', authEvents);
  app.route('/v1/items', items);
  app.route('/v1/now', now);
  app.route('/v1/signals', signals);
  app.route('/v1/guardrails', guardrails);
  app.route('/v1/me', me);
  app.route('/v1/llm', llm);
  app.route('/admin', admin);
  app.route('/v1/jennifer', jennifer);
  app.route('/v1/rhythm', rhythm);
  app.route('/v1/metrics', metrics);
  app.route('/v1/geo', geo);
  return app;
}
