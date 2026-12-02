import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { HTTPException } from 'hono/http-exception';
import type { Env } from './config';
import { DEFAULTS, num } from './config';
import { requireAuth, requireScope } from './lib/auth';
import { slidingWindow } from './lib/rate-limit';
import { DomainError } from './do/tx';
import type { UserData } from './store/user-data';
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
import { attachments } from './routes/attachments';
import { accountExport } from './routes/export';
import { behavior } from './routes/behavior';
import { feedback } from './routes/feedback';
import { handoffs } from './routes/handoffs';
import { releases } from './routes/releases';
import { releaseBase, releasePublishBase } from './releases/contract';
import writer from '../scripts/releases/writer';

export type AppEnv = { Bindings: Env; Variables: { userId: string; hub: UserData } };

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

/** 每用户 DO 的 stub。绑定缺失返回 null，由中间件失败关闭为 503。 */
function userHub(env: Env, sub: string): UserData | null {
  if (!env.USER_HUB) return null;
  return env.USER_HUB.get(env.USER_HUB.idFromName(sub)) as unknown as UserData;
}

/** DomainError 经 DO RPC 后类身份可能丢失，按 name 兜底映射；只返回状态与消息，不带 sub。 */
function domainStatus(err: unknown): number | null {
  if (err instanceof DomainError) return err.status;
  if (err && typeof err === 'object' && 'name' in err) {
    switch ((err as { name?: unknown }).name) {
      case 'BadRequestError':
        return 400;
      case 'NotFoundError':
        return 404;
      case 'ConflictError':
        return 409;
      case 'CursorGoneError':
        return 410;
    }
  }
  return null;
}

export function makeApp(env: Env): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const allowed = allowedHosts(env.ALLOWED_HOSTS);

  // 生产只认 ALLOWED_HOSTS；jellit 是切流目标，切流前当前线上是 jnify。workers.dev 已关闭。
  // localhost / 127.0.0.1 只在非生产放行，供 wrangler dev 与单测使用。
  app.use('*', async (c, next) => {
    const host = hostnameOf(c.req.header('host') ?? new URL(c.req.url).host);
    if (!hostAllowed(host, c.env?.APP_ENV, allowed)) return c.json({ detail: 'host not allowed' }, 403);
    await next();
  });

  app.use('*', cors({ origin: (env.CORS_ORIGINS ?? DEFAULTS.CORS_ORIGINS).split(',').map((s) => s.trim()) }));

  // 业务接口：先鉴权拿到 CausallyID sub，再取该用户的 DO；不再经过旧 Node 数据服务。
  // behavior / feedback / handoffs 由 requireAuth 内部放行，改由下面的 requireScope 检查最小 scope。
  app.use('/v1/*', requireAuth);
  const behaviorScope = (method: string) =>
    method === 'GET' || method === 'HEAD' ? 'jellit.behavior.read' : 'jellit.behavior.write';
  app.use('/v1/behavior/*', requireScope(behaviorScope));
  app.use('/v1/feedback', requireScope('jellit.feedback.write'));
  app.use('/v1/feedback/*', requireScope('jellit.feedback.write'));
  const handoffScope = (method: string) =>
    method === 'GET' || method === 'HEAD' ? 'jellit.handoff.read' : 'jellit.handoff.write';
  app.use('/v1/handoffs', requireScope(handoffScope));
  app.use('/v1/handoffs/*', requireScope(handoffScope));
  app.use('/v1/*', async (c, next) => {
    // 删除 capability 只读 D1，不触碰 DO；不应因为拿不到 userId 而失败或创建空 DO。
    if (/^\/v1\/behavior\/deletion\/[^/]+$/.test(c.req.path)) return next();
    const hub = userHub(c.env, c.get('userId'));
    if (!hub) return c.json({ detail: 'user hub not bound' }, 503);
    c.set('hub', hub);
    const limit = num(c.env, 'RATE_LIMIT_PER_MINUTE');
    if (limit > 0) {
      const allow = slidingWindow(`${c.get('userId')}:${c.req.path}`, limit, 60_000);
      if (!allow()) return c.json({ detail: 'rate limit exceeded' }, 429);
    }
    await next();
  });

  app.onError((err, c) => {
    if (err instanceof HTTPException) return err.getResponse();
    const status = domainStatus(err);
    if (status !== null) return c.json({ detail: (err as Error).message }, status as 400 | 404 | 409 | 410);
    console.error(err);
    return c.json({ detail: err instanceof SyntaxError ? 'invalid request body' : 'internal error' }, err instanceof SyntaxError ? 400 : 500);
  });
  app.notFound((c) => c.json({ detail: 'not found' }, 404));

  // /auth/verify 由同一 Worker 的 [assets] 静态站点处理；Worker 只接 /api/*（含账号删除回调）、/v1/*、/admin*、/health。
  app.route('/', health);
  // Dispatch the public reader with only its bucket. Credentials are never
  // required for catalog or artifact reads, nor forwarded into the reader.
  const publicReleases = new Hono().route(releaseBase, releases);
  app.on(['GET', 'HEAD'], [`${releaseBase}/channels`, `${releaseBase}/files/:version/:name`], c => {
    const url = new URL(c.req.url);
    url.search = '';
    const headers = new Headers();
    for (const name of ['range', 'if-range', 'if-none-match']) {
      const value = c.req.raw.headers.get(name);
      if (value !== null) headers.set(name, value);
    }
    const req = new Request(url, { method: c.req.method, headers, signal: c.req.raw.signal });
    return publicReleases.fetch(req, { RELEASES: c.env.RELEASES });
  });
  app.all(`${releasePublishBase}/*`, async c => {
    c.header('cache-control', 'private, no-store');
    const { RELEASES, PUBLISH_TOKEN, WITHDRAW_TOKEN } = c.env;
    if (!RELEASES || (PUBLISH_TOKEN && PUBLISH_TOKEN === WITHDRAW_TOKEN)) return c.body(null, 403);
    const url = new URL(c.req.url);
    url.pathname = url.pathname.slice(releasePublishBase.length);
    return writer.fetch(new Request(url, c.req.raw), { RELEASES, PUBLISH_TOKEN: PUBLISH_TOKEN ?? '', WITHDRAW_TOKEN });
  });
  app.route('/', authEvents);
  app.route('/v1/items', items);
  app.route('/v1/now', now);
  app.route('/v1/signals', signals);
  app.route('/v1/guardrails', guardrails);
  app.route('/v1/me', me);
  app.route('/v1/me', accountExport);
  app.route('/v1/llm', llm);
  app.route('/admin', admin);
  app.route('/v1/jennifer', jennifer);
  app.route('/v1/rhythm', rhythm);
  app.route('/v1/metrics', metrics);
  app.route('/v1/geo', geo);
  app.route('/v1/attachments', attachments);
  app.route('/v1/behavior', behavior);
  app.route('/v1/feedback', feedback);
  app.route('/v1/handoffs', handoffs);
  return app;
}
