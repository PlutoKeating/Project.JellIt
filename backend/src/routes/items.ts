import { Hono } from 'hono';
import type { AppEnv } from '../app';
import { CAPTURE_MESSAGE } from '../services/capture';
import { decisionMessage } from '../services/decision-feedback';
import type { Item, SourceIdentity } from '../store/user-store';

export const items = new Hono<AppEnv>();

const ALLOWED_CATEGORIES = ['life', 'chore', 'bill', 'return', 'study', 'social'];
const ALLOWED_DECISIONS = ['now', 'later', 'drop', 'rescue'];

function parseSource(value: unknown): SourceIdentity | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as { type?: unknown; id?: unknown; revision?: unknown };
  if (typeof raw.type !== 'string' || !raw.type.trim() || typeof raw.id !== 'string' || !raw.id.trim()) {
    return undefined;
  }
  const source: SourceIdentity = { type: raw.type.trim(), id: raw.id.trim() };
  if (Number.isFinite(Number(raw.revision))) source.revision = Number(raw.revision);
  return source;
}

function itemToOut(item: Item) {
  return {
    id: item.id,
    title: item.title,
    raw_text: item.raw_text,
    category: item.category,
    status: item.status,
    importance: item.importance,
    urgency: item.urgency,
    abandon_cost: item.abandon_cost,
    est_minutes: item.est_minutes,
    due_at: item.due_at,
    created_at: item.created_at,
    updated_at: item.updated_at,
    closed_at: item.closed_at,
  };
}

items.post('/capture', async (c) => {
  const hub = c.get('hub');
  const body = await c.req.json<{
    raw_text?: string;
    source_type?: string;
    source?: unknown;
    category?: string;
    due_at?: string;
    est_minutes?: number;
  }>();
  if (!body.raw_text?.trim()) return c.json({ detail: 'raw_text is required' }, 422);
  const out = await hub.capture({
    rawText: body.raw_text,
    sourceType: body.source_type,
    category: body.category,
    dueAt: body.due_at ? new Date(body.due_at) : null,
    estMinutes: body.est_minutes,
    source: parseSource(body.source),
  });
  if (!out.item) return c.json({ detail: 'item not found' }, 404);
  return c.json({ item: itemToOut(out.item), status: out.status, message: CAPTURE_MESSAGE });
});

items.get('/', async (c) => {
  const rows = await c.get('hub').listItems(c.req.query('status') || undefined);
  return c.json(rows.map((row) => ({ ...itemToOut(row), reason_text: row.reason_text })));
});

items.patch('/:itemId', async (c) => {
  const body = await c.req.json<{
    title?: string;
    category?: string;
    due_at?: string | null;
    est_minutes?: number;
    muted?: boolean;
  }>();
  const patch: Record<string, unknown> = {};
  if (typeof body.title === 'string' && body.title.trim()) patch.title = body.title.trim();
  if (typeof body.category === 'string' && ALLOWED_CATEGORIES.includes(body.category)) patch.category = body.category;
  if (body.due_at !== undefined) patch.due_at = body.due_at === null ? null : new Date(body.due_at).toISOString();
  if (Number.isFinite(Number(body.est_minutes))) patch.est_minutes = Math.max(1, Number(body.est_minutes));
  if (typeof body.muted === 'boolean') patch.muted_at = body.muted ? new Date().toISOString() : null;
  if (!Object.keys(patch).length) return c.json({ detail: 'nothing to update' }, 422);

  const out = await c.get('hub').updateItem({ itemId: c.req.param('itemId'), patch });
  if (!out.item) return c.json({ detail: 'item not found' }, 404);
  return c.json({ item: itemToOut(out.item) });
});

items.delete('/:itemId', async (c) => {
  const out = await c.get('hub').deleteItem({ itemId: c.req.param('itemId') });
  if (!out.deleted) return c.json({ detail: 'item not found' }, 404);
  return c.json({ deleted: true });
});

items.post('/:itemId/decision', async (c) => {
  const body = await c.req.json<{ decision?: string; reason?: string }>();
  const decision = body.decision ?? '';
  if (!ALLOWED_DECISIONS.includes(decision)) {
    return c.json({ detail: `invalid decision: ${decision}` }, 422);
  }
  const itemId = c.req.param('itemId');
  const out = await c.get('hub').decide({ itemId, decision, reason: body.reason ?? '' });
  return c.json({ id: itemId, status: out.status, message: decisionMessage(decision) });
});

// 来源系统（日历等）撤销：Task 2 的 no-op 结果在路由层显式映射，不伪装成功。
items.post('/cancel-source', async (c) => {
  const body = await c.req.json<{ source?: unknown; item_id?: string }>();
  const source = parseSource(body.source);
  if (!source) return c.json({ detail: 'source type and id are required' }, 422);
  const out = await c.get('hub').cancelFromSource({
    source,
    itemId: typeof body.item_id === 'string' && body.item_id ? body.item_id : undefined,
  });
  if (out.cancelled) return c.json({ cancelled: true });
  if (out.reason === 'terminal') return c.json({ detail: 'item is terminal', reason: out.reason }, 409);
  return c.json({ detail: 'source item not found', reason: out.reason }, 404);
});
