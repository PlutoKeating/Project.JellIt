import { Hono } from 'hono';
import type { AppEnv } from '../app';
import { subHash } from '../lib/causally';

export const metrics = new Hono<AppEnv>();

const ALLOWED_EVENTS = new Set(['capture', 'nudge_sent', 'nudge_opened', 'decision', 'rescue_action', 'complaint']);

// 事件 id 只接受 UUID 或十六进制 hash；任意文本会让跨账号去重键不可控。
const EVENT_ID = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{32}|[0-9a-f]{40}|[0-9a-f]{64})$/i;

// 指标只写 D1 usage_log 的计数（kind/quantity），不存标题、正文或原始 sub。
// event_id 作为可选去重键，供客户端重试时不重复计数；唯一性按 (sub_hash, event_id)，
// 由 migrations/0002_usage_log_scoped_event.sql 保证。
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
  if (body.event_id !== undefined && (typeof body.event_id !== 'string' || !EVENT_ID.test(body.event_id))) {
    return c.json({ detail: 'event_id must be a UUID or hex hash' }, 422);
  }
  const quantity = Number.isFinite(Number(body.duration_minutes)) ? Number(body.duration_minutes) : 1;
  // 唯一索引是大小写敏感的：UUID/hash 统一小写，避免同一 id 的大小写变体重复计数。
  const eventId = body.event_id?.toLowerCase() ?? null;
  const createdAt = body.occurred_at ? new Date(body.occurred_at).getTime() : Date.now();
  const hash = await subHash(c.get('userId'));
  await db
    .prepare(
      `INSERT INTO usage_log (sub_hash, event_id, kind, quantity, created_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(sub_hash, event_id) WHERE event_id IS NOT NULL DO NOTHING`,
    )
    .bind(hash, eventId, `metric:${eventType}`, quantity, createdAt)
    .run();
  return c.json({ ok: true });
});
