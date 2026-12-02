import { Hono } from 'hono';
import type { AppEnv } from '../app';
import { csv, purgeAccount, verifyDeletionEvent } from '../lib/causally';

export const authEvents = new Hono<AppEnv>();

// CausallyID 账号删除推送（RISC）：body 是 secevent+jwt（typ、ES256、aud 都会校验）。
// 生产登记的回调是 https://jellit.plutokeating.beer/api/auth/events（同域 Worker Route 接管 /api/*）。
// 校验失败回 400 且不删除；只有幂等写墓碑成功后才回 202。
authEvents.post('/api/auth/events', async (c) => {
  const issuer = c.env.CAUSALLY_ISSUER;
  const clientIds = csv(c.env.CAUSALLY_CLIENT_IDS);
  if (!issuer || clientIds.length === 0 || !c.env.DB) return c.json({ detail: 'server misconfigured' }, 500);

  let verified: { sub: string; jti: string };
  try {
    verified = await verifyDeletionEvent((await c.req.text()).trim(), { issuer, clientIds });
  } catch {
    return c.json({ detail: 'invalid event' }, 400);
  }
  await purgeAccount(c.env.DB, verified.sub, verified.jti);
  return c.body(null, 202);
});
