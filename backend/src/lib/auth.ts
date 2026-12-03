import type { MiddlewareHandler } from 'hono';
import type { AppEnv } from '../app';
import { csv, isDeleted, TokenError, verifyAccessToken, verifyJwt, type DelegatedClientPolicy, type Need } from './causally';

export type { Need } from './causally';
export { verifyJwt } from './causally';

// 登录：统一用 CausallyID（三产品同一个 issuer/sub）。Worker 用运行时配置的 issuer 读发现文档，
// 再用 JWKS 自己验签，不回头问账号服务。
//   - sub：CausallyID 账号编号；每用户 DO = idFromName(sub)，D1 只存 sub_hash，没有 users 表；
//   - 权限按 scope：读接口要 jellit.items.read，改动要 jellit.items.write；
//   - 普通登录只认 CAUSALLY_CLIENT_IDS；委托授权另按下列方法及路径限制。
// 账号删除后 deleted_subs 有该 sub 的墓碑，后续请求返回 410。
type ScopedPrefix = '/v1/behavior' | '/v1/feedback' | '/v1/handoffs';
const SELF_SCOPED: ScopedPrefix[] = ['/v1/behavior', '/v1/feedback', '/v1/handoffs'];

function selfScoped(path: string): boolean {
  return SELF_SCOPED.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
}

/** 删除 capability 是公开的 sub_hash 凭证，不能要求已失效的访问令牌。 */
function deletionCapability(path: string): boolean {
  return /^\/v1\/behavior\/deletion\/[^/]+$/.test(path);
}

// 精确列出已批准的操作；新增同前缀接口不会自动向外部客户端开放。
const HANDOFF_CLIENT: DelegatedClientPolicy = {
  clientId: 'sayit-jellit-handoff',
  exactScopes: ['openid', 'offline_access', 'jellit.handoff.read', 'jellit.handoff.write'],
};
const BEHAVIOR_READER: DelegatedClientPolicy = {
  clientId: 'gleanit-jellit-reader',
  exactScopes: ['jellit.behavior.read'],
};

function delegatedClient(path: string, method: string): DelegatedClientPolicy | undefined {
  if (method === 'GET') {
    if (path === '/v1/behavior/snapshot' || path === '/v1/behavior/events') return BEHAVIOR_READER;
    if (/^\/v1\/handoffs\/[^/]+\/[^/]+$/.test(path)) return HANDOFF_CLIENT;
  }
  if (method === 'POST' && ['/v1/handoffs', '/v1/handoffs/cancel', '/v1/handoffs/delete'].includes(path)) {
    return HANDOFF_CLIENT;
  }
}

function tokenFailureStatus(error: unknown): 401 | 403 {
  return error instanceof TokenError ? error.status : 401;
}

export const requireAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  // 行为流与行动链用各自的最小 scope，由路由前的 requireScope 处理，不要求 items.*。
  if (selfScoped(c.req.path)) return next();
  const header = c.req.header('Authorization');
  if (!header?.startsWith('Bearer ')) return c.json({ detail: 'unauthorized' }, 401);
  const issuer = c.env?.CAUSALLY_ISSUER;
  const clientIds = csv(c.env?.CAUSALLY_CLIENT_IDS);
  if (!issuer || clientIds.length === 0) return c.json({ detail: 'server misconfigured' }, 500);
  const need: Need = c.req.method === 'GET' || c.req.method === 'HEAD' ? 'read' : 'write';

  let sub: string;
  try {
    sub = await verifyJwt(header.slice(7), { issuer, clientIds, need });
  } catch (error) {
    return c.json({ detail: tokenFailureStatus(error) === 403 ? 'forbidden' : 'unauthorized' }, tokenFailureStatus(error));
  }
  // 生产部署一定绑定 D1；绑定缺失时不能假装没有墓碑，鉴权请求一律 503。
  if (!c.env.DB) {
    if ((c.env.APP_ENV ?? 'development') === 'production') {
      return c.json({ detail: 'deletion state unavailable' }, 503);
    }
  } else {
    try {
      if (await isDeleted(c.env.DB, sub)) return c.json({ detail: 'account deleted' }, 410);
    } catch (err) {
      // 绑定存在但表未建/查询失败：同样 fail closed，避免把已删除账号放行。
      console.error('deleted_subs check failed', err);
      return c.json({ detail: 'deletion state unavailable' }, 503);
    }
  }

  c.set('userId', sub);
  await next(); // 下游错误交给 app.onError/500，不得吞成 401
};

/**
 * 行为流与行动链使用各自的最小 scope，不沿用 items.read/write。
 * 与 requireAuth 共用同一 CausallyID 验签、受众检查与 deleted_subs 失败关闭规则。
 * scope 可传入固定字符串，或按请求方法选择（GET/HEAD 读，其余写）。
 */
export function requireScope(
  scope: string | ((method: string) => string),
): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (deletionCapability(c.req.path)) return next();
    const header = c.req.header('Authorization');
    if (!header?.startsWith('Bearer ')) return c.json({ detail: 'unauthorized' }, 401);
    const issuer = c.env?.CAUSALLY_ISSUER;
    const clientIds = csv(c.env?.CAUSALLY_CLIENT_IDS);
    if (!issuer || clientIds.length === 0) return c.json({ detail: 'server misconfigured' }, 500);
    const needed = typeof scope === 'function' ? scope(c.req.method) : scope;

    let sub: string;
    try {
      const delegation = delegatedClient(c.req.path, c.req.method);
      const payload = await verifyAccessToken(header.slice(7), {
        issuer,
        clientIds,
        scope: needed,
        delegatedClient: delegation,
        // 已批准的委托方法只接受其专用客户端；其他 scope 路由仍保留原生 app 的内部业务能力。
        routeClientIds: delegation ? [] : clientIds.filter((clientId) => clientId === 'jellit-app'),
      });
      sub = String(payload.sub);
    } catch (error) {
      return c.json({ detail: tokenFailureStatus(error) === 403 ? 'forbidden' : 'unauthorized' }, tokenFailureStatus(error));
    }
    if (!c.env.DB) {
      if ((c.env.APP_ENV ?? 'development') === 'production') {
        return c.json({ detail: 'deletion state unavailable' }, 503);
      }
    } else {
      try {
        if (await isDeleted(c.env.DB, sub)) return c.json({ detail: 'account deleted' }, 410);
      } catch (err) {
        console.error('deleted_subs check failed', err);
        return c.json({ detail: 'deletion state unavailable' }, 503);
      }
    }

    c.set('userId', sub);
    await next();
  };
}
