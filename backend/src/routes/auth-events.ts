import { Hono } from 'hono';
import type { AppEnv } from '../app';
import { DEFAULTS } from '../config';
import { csv, recordDeletion, verifyDeletionEvent } from '../lib/causally';
import { markDeleted } from '../meta/d1';

export const authEvents = new Hono<AppEnv>();

/** 删除事件只是一个小型 secevent+jwt；超过 64 KiB 的请求体在验签前拒绝。 */
export const MAX_EVENT_BYTES = 64 * 1024;

/**
 * 流式读取请求体，超过 [max] 字节立即取消流并返回 null。
 * 不能先 `c.req.text()` 再量大小：chunked 请求没有 Content-Length，会把整个 body 缓冲完才拒绝。
 */
async function readCappedBody(req: Request, max: number): Promise<string | null> {
  if (!req.body) return '';
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > max) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

// CausallyID 账号删除推送（RISC）：body 是 secevent+jwt（typ、ES256、aud 都会校验）。
// 生产登记的回调是 https://jellit.plutokeating.beer/api/auth/events（同域 Worker Route 接管 /api/*）。
// 校验失败回 400 且不删除；只有 deleted_subs + pending_deletions 同一 batch 提交后才可能回 202。
// 紧接着把 D1 账号索引置为 deleted（markDeleted 不创建待执行任务，任务仍由 recordDeletion 负责）。
// DELETION_CONSUMER_READY 不是 "1" 时（Task 8 消费者未就绪），任务照常持久化但回 503，
// 让平台继续重试；不声称 DO/R2 已清理。DB 未绑定或写入失败同样回 503。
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
  const raw = await readCappedBody(c.req.raw, MAX_EVENT_BYTES);
  if (raw === null) {
    return c.json({ detail: 'event too large' }, 413);
  }

  let verified: { sub: string; jti: string };
  try {
    verified = await verifyDeletionEvent(raw.trim(), { issuer, clientIds });
  } catch {
    return c.json({ detail: 'invalid event' }, 400);
  }

  try {
    // capability 回执、删除墓碑与待执行任务同一批提交；任何清理都必须发生在这之后。
    const job = await recordDeletion(c.env.DB, verified.sub, verified.jti, {
      receiptKind: 'account_purged',
      receiptVersion: 1,
    });
    // 持久删除任务已提交；再把跨用户账号索引置为 deleted，管理面与统计才反映删除。
    await markDeleted(c.env.DB, verified.sub);
    const ready = (c.env.DELETION_CONSUMER_READY ?? DEFAULTS.DELETION_CONSUMER_READY) === '1';
    if (!ready) return c.json({ detail: 'deletion_not_ready' }, 503);
    return c.json({ state: job.state }, 202);
  } catch (err) {
    console.error('account deletion enqueue failed', err);
    return c.json({ detail: 'deletion_not_ready' }, 503);
  }
});
