import { Hono } from 'hono';
import type { AppEnv } from '../app';
import { buildNudge, freshOrReuseWindow, type ItemRowLike } from '../services/orchestrator';
import { draft } from '../services/brain';
import { getRhythm, type RhythmPolicy } from '../services/rhythm';
import type { WindowResult } from '../services/window-engine';

export const now = new Hono<AppEnv>();

const ACTIVE = new Set(['parked', 'window_candidate', 'nudged']);
const MAX_CANDIDATES = 20; // F1：候选上限，避免事项多时延迟线性增长

function dynamicGreeting(tz: string): string {
  const weekMap: Record<string, string> = { Sun: '周日', Mon: '周一', Tue: '周二', Wed: '周三', Thu: '周四', Fri: '周五', Sat: '周六' };
  try {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', hour: '2-digit', hour12: false }).formatToParts(new Date());
    const weekday = weekMap[parts.find((p) => p.type === 'weekday')?.value ?? ''] ?? '周六';
    const hour = (Number(parts.find((p) => p.type === 'hour')?.value ?? 10) || 0) % 24;
    const period = hour < 6 ? '凌晨' : hour < 12 ? '上午' : hour < 18 ? '下午' : '晚上';
    return `${weekday}${period} · 只被允许想一件事`;
  } catch {
    return '周六上午 · 只被允许想一件事';
  }
}

/** 简单并发池：限制同时进行的窗口计算数（F1） */
async function mapWithConcurrency<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return results;
}

now.get('/', async (c) => {
  const hub = c.get('hub');
  const profile = await hub.readProfile();
  const tz = profile.timezone || 'UTC';
  const candidates = (await hub.listItems())
    .filter((item) => ACTIVE.has(item.status) && item.muted_at == null)
    .sort((a, b) => (a.updated_at < b.updated_at ? -1 : 1))
    .slice(0, MAX_CANDIDATES);
  if (candidates.length === 0) {
    return c.json({
      greeting: dynamicGreeting(tz),
      headline: '现在，只递一件顺手的',
      item: null,
      empty_message: '没有必须此刻处理的事',
    });
  }
  const ctx = await hub.latestContext();
  const guardrails = await hub.readGuardrails();

  const rhythmCache = new Map<string, RhythmPolicy>();
  const rhythmFor = async (category: string): Promise<RhythmPolicy> => {
    const hit = rhythmCache.get(category);
    if (hit) return hit;
    const r = await getRhythm(hub, category);
    rhythmCache.set(category, r);
    return r;
  };

  const items: ItemRowLike[] = candidates.map((r) => ({
    id: r.id,
    title: r.title,
    category: r.category,
    dueAt: r.due_at ? new Date(r.due_at) : null,
  }));
  const scored = await mapWithConcurrency(candidates, 6, async (row, i) => {
    const rhythm = await rhythmFor(row.category);
    const { windowId, result } = await freshOrReuseWindow(hub, items[i], { contextFeatures: ctx ?? undefined, rhythm });
    return { item: items[i], row, windowId, result, cooldownHours: rhythm.cooldownHours };
  });
  scored.sort((a, b) => b.result.fitScore - a.result.fitScore);

  // 「晚点」冷却：最近 cooldownHours（默认 72h，Q15）内选过 later 的事项移到队列尾
  const sinceIso = new Date(Date.now() - 30 * 86400_000).toISOString();
  const recentDecisions = await hub.recentLaterDecisions(candidates.map((x) => x.id), sinceIso);
  const latestByItem = new Map<string, { decidedAt: number }>();
  for (const d of recentDecisions) {
    if (!d.item_id || latestByItem.has(d.item_id)) continue;
    latestByItem.set(d.item_id, { decidedAt: new Date(d.decided_at).getTime() });
  }
  const deferredIds = new Set<string>();
  for (const s of scored) {
    const last = latestByItem.get(s.item.id);
    if (last && Date.now() - last.decidedAt < s.cooldownHours * 3600_000) deferredIds.add(s.item.id);
  }
  const deferred = scored.filter((x) => deferredIds.has(x.item.id));
  const nonDeferred = scored.filter((x) => !deferredIds.has(x.item.id));
  const ranked = nonDeferred.length > 0
    ? [...nonDeferred, ...deferred]
    : deferred.length > 0
      ? [...deferred].sort((a, b) => (latestByItem.get(a.item.id)?.decidedAt ?? 0) - (latestByItem.get(b.item.id)?.decidedAt ?? 0))
      : scored;
  const best = ranked[0];

  let nudgeId: string | null = null;
  if (!deferredIds.has(best.item.id)) {
    nudgeId = await buildNudge(
      hub,
      best.item,
      {
        quietHoursStart: guardrails.quiet_hours_start,
        quietHoursEnd: guardrails.quiet_hours_end,
        maxNudgeBudget: guardrails.max_nudge_budget,
      },
      best.windowId,
      best.result,
      new Date(),
      tz,
    );
    if (nudgeId) {
      // 已知遗留：状态推进是独立的 system_fact item.updated 事件，没有和 nudge.created 放在同一事务。
      // Task 7 把“选窗口 + 建提醒 + 置 nudged”收进一个专用事务；在此之前保留这条显式注释，避免被误认为原子。
      await hub.updateItem({ itemId: best.item.id, patch: { status: 'nudged' }, authority: 'system_fact' });
    }
  }

  const { options } = draft(best.item, best.result);
  return c.json({
    greeting: dynamicGreeting(tz),
    headline: '现在，只递一件顺手的',
    item: {
      id: best.item.id,
      title: best.item.title,
      raw_text: best.row.raw_text,
      category: best.item.category,
      status: nudgeId ? 'nudged' : best.row.status,
      due_at: best.row.due_at,
      est_minutes: best.row.est_minutes ?? 5,
      created_at: best.row.created_at,
      updated_at: best.row.updated_at,
      reason_code: best.result.reasonCode,
      reason_text: best.result.reasonText,
      fit_score: best.result.fitScore,
      options,
    },
    empty_message: null,
  });
});
