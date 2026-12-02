import type { MiddlewareHandler } from 'hono';
import type { Env } from '../config';
import type { Db } from '../db';
import { restInsert } from '../db';
import { csv, isDeleted, verifyJwt, type Need } from './causally';

export type { Need } from './causally';
export { verifyJwt } from './causally';

// 登录：统一用 CausallyID（三产品同一个 issuer/sub）。Worker 用运行时配置的 issuer 读发现文档，
// 再用 JWKS 自己验签，不回头问账号服务。
//   - sub：CausallyID 账号编号，即 users.id；
//   - 权限按 scope：读接口要 jellit.items.read，改动要 jellit.items.write；
//   - 受众/客户端只认 CAUSALLY_CLIENT_IDS（jellit-app、jellit-web）。
// 账号删除后 deleted_subs 有该 sub 的墓碑，后续请求返回 410。
export const requireAuth: MiddlewareHandler<{ Bindings: Env; Variables: { userId: string } }> = async (c, next) => {
  const header = c.req.header('Authorization');
  if (!header?.startsWith('Bearer ')) return c.json({ detail: 'unauthorized' }, 401);
  const issuer = c.env?.CAUSALLY_ISSUER;
  const clientIds = csv(c.env?.CAUSALLY_CLIENT_IDS);
  if (!issuer || clientIds.length === 0) return c.json({ detail: 'server misconfigured' }, 500);
  const need: Need = c.req.method === 'GET' || c.req.method === 'HEAD' ? 'read' : 'write';

  let sub: string;
  try {
    sub = await verifyJwt(header.slice(7), { issuer, clientIds, need });
  } catch {
    return c.json({ detail: 'unauthorized' }, 401);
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

export async function ensureUser(db: Db, userId: string): Promise<void> {
  // upsert：users 首访懒创建（幂等）
  await restInsert(db, 'users', { id: userId }, { onConflict: 'id' });
}
