// 行为结果流：只读快照、append-only 事件、权威投递回执与删除回执。
// 读取不产生副作用；投递回执只证明触达事实，不写决定、不把事项标为完成。
import { Hono } from 'hono';
import type { AppEnv } from '../app';
import { slidingWindow } from '../lib/rate-limit';
import { getDeletionReceipt, type DeletionReceiptRow } from '../meta/d1';
import { parseDeliveryBody, parseEventQuery } from '../services/behavior';

export const behavior = new Hono<AppEnv>();

behavior.get('/snapshot', async (c) => {
  return c.json(await c.get('hub').behaviorSnapshot());
});

behavior.get('/events', async (c) => {
  const query = parseEventQuery({ after: c.req.query('after'), limit: c.req.query('limit') });
  return c.json(await c.get('hub').listBehaviorEvents(query));
});

behavior.post('/delivery', async (c) => {
  const input = parseDeliveryBody((await c.req.json()) as Record<string, unknown>);
  const out = await c.get('hub').recordDelivery(input);
  return c.json({
    event_id: out.eventId,
    cursor: out.cursor,
    revision: out.revision,
    nudge_id: input.nudgeId,
    status: out.status,
    authority: 'delivery_receipt',
    // 权威投递回执不是完成证据；打开/送达都不能被消费方当成 done。
    completion: false,
  });
});

// capability 回执：用 sub_hash 作为删除凭证，不要求已失效的访问令牌，也不经过 DO。
// 只读 D1；未知或格式不合法的 capability 一律 404，避免把格式错误与存在性分开。
behavior.get('/deletion/:receipt', async (c) => {
  const allow = slidingWindow(
    `deletion:${c.req.header('cf-connecting-ip') ?? c.req.header('x-forwarded-for') ?? 'unknown'}`,
    60,
    60_000,
  );
  if (!allow()) return c.json({ detail: 'rate limit exceeded' }, 429);
  if (!c.env.DB) return c.json({ detail: 'deletion state unavailable' }, 503);
  let found: DeletionReceiptRow | null;
  try {
    found = await getDeletionReceipt(c.env.DB, c.req.param('receipt'));
  } catch (err) {
    console.error('deletion receipt lookup failed', err);
    return c.json({ detail: 'deletion state unavailable' }, 503);
  }
  if (!found) return c.json({ detail: 'receipt not found' }, 404);
  return c.json({
    deleted: true,
    deleted_at: Number(found.deleted_at),
    kind: found.kind,
    version: Number(found.version),
    state: found.state,
  });
});
