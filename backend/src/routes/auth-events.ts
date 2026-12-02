import { Hono } from 'hono';
import type { AppEnv } from '../app';
import { csv, recordDeletion, verifyDeletionEvent } from '../lib/causally';

export const authEvents = new Hono<AppEnv>();

/** 删除事件只是一个小型 secevent+jwt；超过 64 KiB 的请求体在验签前拒绝。 */
export const MAX_EVENT_BYTES = 64 * 1024;

// CausallyID 账号删除推送（RISC）：body 是 secevent+jwt（typ、ES256、aud 都会校验）。
// 生产登记的回调是 https://jellit.plutokeating.beer/api/auth/events（同域 Worker Route 接管 /api/*）。
// 校验失败回 400 且不删除；只有 deleted_subs + pending_deletions 同一 batch 提交后才回 202。
// DB 未绑定或写入失败回 503 deletion_not_ready，让平台继续重试，不丢事件。
authEvents.post('/api/auth/events', async (c) => {
  const issuer = c.env.CAUSALLY_ISSUER;
  const clientIds = csv(c.env.CAUSALLY_CLIENT_IDS);
  if (!issuer || clientIds.length === 0 || !c.env.DB) {
    return c.json({ detail: 'deletion_not_ready' }, 503);
  }

  const declared = Number(c.req.header('content-length'));
  if (Number.isFinite(declared) && declared > MAX_EVENT_BYTES) {
    return c.json({ detail: 'event too large' }, 413);
  }
  const raw = await c.req.text();
  if (new TextEncoder().encode(raw).length > MAX_EVENT_BYTES) {
    return c.json({ detail: 'event too large' }, 413);
  }

  let verified: { sub: string; jti: string };
  try {
    verified = await verifyDeletionEvent(raw.trim(), { issuer, clientIds });
  } catch {
    return c.json({ detail: 'invalid event' }, 400);
  }

  try {
    const job = await recordDeletion(c.env.DB, verified.sub, verified.jti);
    return c.json({ state: job.state }, 202);
  } catch (err) {
    console.error('account deletion enqueue failed', err);
    return c.json({ detail: 'deletion_not_ready' }, 503);
  }
});
