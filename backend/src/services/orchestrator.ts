import type { UserData } from '../store/user-data';
import { computeWindow, type WindowResult, type RhythmLike } from './window-engine';
import { shouldNudge, type GuardrailsLike } from './escalation';
import { draft } from './brain';

export interface ItemRowLike {
  id: string;
  title: string;
  category: string;
  dueAt: Date | null;
}

// 若既有 window 未过期则复用（不重复 Nudge）；否则新建并落库。
export async function freshOrReuseWindow(
  hub: UserData,
  item: ItemRowLike,
  opts: { contextFeatures?: Record<string, unknown>; now?: Date; rhythm?: RhythmLike } = {},
): Promise<{ windowId: string; result: WindowResult }> {
  const now = opts.now ?? new Date();
  const existing = await hub.latestWindow(item.id);
  if (existing && new Date(existing.end_at).getTime() > now.getTime()) {
    return {
      windowId: existing.id,
      result: {
        reasonCode: existing.reason_code,
        reasonText: existing.reason_text,
        fitScore: Number(existing.fit_score ?? 0),
        windowStart: new Date(existing.start_at),
        windowEnd: new Date(existing.end_at),
      },
    };
  }
  const result = computeWindow(item, { contextFeatures: opts.contextFeatures, now, rhythm: opts.rhythm });
  const out = await hub.openWindow({
    itemId: item.id,
    windowStart: result.windowStart.toISOString(),
    windowEnd: result.windowEnd.toISOString(),
    fitScore: result.fitScore,
    reasonCode: result.reasonCode,
    reasonText: result.reasonText,
    status: 'served',
  });
  return { windowId: out.window_id, result };
}

// 窗口级去重 + 安静时段硬护栏；nudge 落库在每用户 DO 的事务里完成。
export async function buildNudge(
  hub: UserData,
  item: ItemRowLike,
  guardrails: GuardrailsLike,
  windowId: string,
  result: WindowResult,
  now: Date = new Date(),
  tz = 'UTC',
): Promise<string | null> {
  if (!shouldNudge(guardrails, now, tz).allowed) return null;
  if (!result.reasonText) return null; // 没有理由不通知
  const existing = [await hub.findNudgeByWindow(windowId)].filter((row): row is { id: string } => row !== null);
  if (existing[0]) return existing[0].id; // 同一窗口只 nudge 一次（B11）
  const { title, body, options } = draft(item, result);
  const out = await hub.createNudge({
    itemId: item.id,
    windowId: windowId,
    intensity: shouldNudge(guardrails, now, tz).intensity,
    channel: 'push',
    title,
    body,
    options,
  });
  return out.nudgeId ?? null;
}
