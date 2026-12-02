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

const PRIMARY_HOST = 'jellit.plutokeating.beer';
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1']);

/** Host 头或 URL 的 hostname，去掉端口并小写；解析失败按空值处理。 */
function hostnameOf(raw: string): string {
  try {
    return new URL(`http://${raw.trim()}`).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function hostAllowed(host: string, appEnv: string | undefined): boolean {
  if (host === PRIMARY_HOST) return true;
  return (appEnv ?? DEFAULTS.APP_ENV) !== 'production' && LOCAL_HOSTS.has(host);
}

export function makeApp(env: Env): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  // 生产只认自定义域；workers.dev 已关闭，这里再挡直接打到 Worker 的其他 Host。
  // localhost / 127.0.0.1 只在非生产放行，供 wrangler dev 与单测使用。
  app.use('*', async (c, next) => {
    const host = hostnameOf(c.req.header('host') ?? new URL(c.req.url).host);
    if (!hostAllowed(host, c.env?.APP_ENV)) return c.json({ detail: 'host not allowed' }, 403);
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
