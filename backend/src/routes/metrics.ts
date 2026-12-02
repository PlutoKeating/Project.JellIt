import { Hono } from 'hono';
import type { AppEnv } from '../app';
import { subHash } from '../lib/causally';

export const metrics = new Hono<AppEnv>();

const ALLOWED_EVENTS = new Set(['capture', 'nudge_sent', 'nudge_opened', 'decision', 'rescue_action', 'complaint']);

// 指标只写 D1 usage_log 的计数（kind/quantity），不存标题、正文或原始 sub。
// event_id 作为可选去重键，供客户端重试时不重复计数。
metrics.post('/events', async (c) => {
  const db = c.env.DB;
  if (!db) return c.json({ detail: 'd1 not bound' }, 503);
  const body = await c.req.json<{
    event_type?: string;
    duration_minutes?: number;
    occurred_at?: string;
    event_id?: string;
  }>();
  const eventType = body.event_type ?? '';
  if (!ALLOWED_EVENTS.has(eventType)) return c.json({ detail: `invalid event_type: ${eventType}` }, 422);
  const quantity = Number.isFinite(Number(body.duration_minutes)) ? Number(body.duration_minutes) : 1;
  const eventId = typeof body.event_id === 'string' && body.event_id ? body.event_id : null;
  const createdAt = body.occurred_at ? new Date(body.occurred_at).getTime() : Date.now();
  const hash = await subHash(c.get('userId'));
  await db
    .prepare(
      `INSERT INTO usage_log (sub_hash, event_id, kind, quantity, created_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(event_id) WHERE event_id IS NOT NULL DO NOTHING`,
    )
    .bind(hash, eventId, `metric:${eventType}`, quantity, createdAt)
    .run();
  return c.json({ ok: true });
});
