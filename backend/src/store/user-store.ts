// 每用户领域写入口。所有方法都在一个 SQLite 事务里完成：
// 先查 event_id 重放，再写领域状态，最后追加事件、推进修订与 outbox。
// 路由和 Jennifer agent 只能经这些方法改事项，不直接写 DO 表。
import { captureValues } from '../services/capture';
import { initSchema } from '../do/schema';
import {
  BadRequestError,
  ConflictError,
  NotFoundError,
  appendEvent,
  replayEvent,
  timestamp,
  timestampOrNull,
  type BehaviorAuthority,
  type BehaviorEventSpec,
  type BehaviorScope,
  type BehaviorSource,
  type DbStorage,
  type EventEnvelopeInput,
  type EventResult,
  type SqlDb,
} from '../do/tx';

export interface Item {
  id: string;
  title: string;
  raw_text: string;
  source_type: string;
  category: string;
  status: string;
  due_at: string | null;
  importance: number;
  urgency: number;
  abandon_cost: number;
  est_minutes: number;
  constraints_json: string | null;
  behavior_source: string | null;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
  muted_at: string | null;
}

export interface Window {
  id: string;
  item_id: string;
  context_id: string | null;
  start_at: string;
  end_at: string;
  fit_score: number | null;
  reason_code: string;
  reason_text: string;
  status: string;
  created_at: string;
  expired_at: string | null;
}

export interface Nudge {
  id: string;
  item_id: string;
  window_id: string | null;
  channel: string;
  title: string;
  body: string;
  status: string;
  scheduled_at: string | null;
  sent_at: string | null;
  opened_at: string | null;
  created_at: string;
}

export interface SourceIdentity {
  type: string;
  id: string;
  revision?: number;
}

export interface EventMeta {
  eventId?: string;
  occurredAt?: string | Date;
  authority?: BehaviorAuthority;
  behaviorSource?: BehaviorSource;
  scope?: BehaviorScope;
}

export interface CaptureInput extends EventMeta {
  itemId?: string;
  rawText: string;
  sourceType?: string;
  category?: string;
  dueAt?: string | Date | null;
  estMinutes?: number;
  title?: string;
  source?: SourceIdentity;
}

export interface UpdateItemInput extends EventMeta {
  itemId: string;
  patch: Record<string, unknown>;
}

export interface DeleteItemInput extends EventMeta {
  itemId: string;
}

export interface OpenWindowInput extends EventMeta {
  windowId?: string;
  itemId: string;
  contextId?: string | null;
  windowStart: string | Date;
  windowEnd: string | Date;
  fitScore?: number | null;
  reasonCode: string;
  reasonText: string;
  status?: string;
}

export interface NudgeOptionInput {
  code: string;
  label: string;
  actionType: string;
  actionPayload?: unknown;
  sortOrder?: number;
}

export interface CreateNudgeInput extends EventMeta {
  nudgeId?: string;
  itemId: string;
  windowId?: string | null;
  intensity?: number;
  channel: string;
  title: string;
  body: string;
  options: NudgeOptionInput[];
  scheduledAt?: string | Date | null;
}

export interface DecideInput extends EventMeta {
  decisionId?: string;
  itemId: string;
  decision: string;
  reason?: string;
  nudgeId?: string | null;
  optionId?: string | null;
}

export interface FeedbackInput extends EventMeta {
  feedbackId?: string;
  decisionId?: string | null;
  feedbackType?: string;
  rating?: number | null;
  comment?: string | null;
}

export interface DeliveryInput extends EventMeta {
  nudgeId: string;
  status?: 'delivered' | 'failed' | 'opened' | string;
  channel?: string;
  receiptId?: string;
}

export interface CancelFromSourceInput extends EventMeta {
  itemId?: string;
  source: SourceIdentity;
}

type CaptureData = { item: Item; item_id: string; status: string };
type CaptureGone = { item: null; item_id: string; status: string };
type UpdateData = { item: Item; item_id: string };
type UpdateGone = { item: null; item_id: string };
type DeleteData = { deleted: true };
type WindowData = { window: Window; window_id: string; item_id: string };
type WindowGone = { window: null; window_id: string; item_id: string };
type NudgeData = { nudgeId: string };
type DecideData = { status: string; decisionId: string };
type FeedbackData = { feedbackId: string };
type DeliveryData = { status: string };
type CancelData = { cancelled: true };

export type CaptureResult = (EventResult & CaptureData) | (EventResult & CaptureGone);
export type UpdateItemResult = (EventResult & UpdateData) | (EventResult & UpdateGone) | { item: null; item_id: string };
export type DeleteItemResult = (EventResult & DeleteData) | { deleted: false };
export type OpenWindowResult = (EventResult & WindowData) | (EventResult & WindowGone);
export type CreateNudgeResult = EventResult & NudgeData;
export type DecideResult = EventResult & DecideData;
export type FeedbackResult = EventResult & FeedbackData;
export type DeliveryResult = EventResult & DeliveryData;
export type CancelFromSourceResult =
  | (EventResult & CancelData)
  | { cancelled: true }
  | { cancelled: false; reason: 'terminal' | 'source_not_found' | 'item_gone' };

const ITEM_COLUMNS = new Set([
  'title',
  'raw_text',
  'source_type',
  'category',
  'status',
  'due_at',
  'importance',
  'urgency',
  'abandon_cost',
  'est_minutes',
  'constraints_json',
  'behavior_source',
  'closed_at',
  'muted_at',
]);

const TIMESTAMP_COLUMNS = new Set(['due_at', 'closed_at', 'muted_at']);
const TERMINAL_STATUSES = new Set(['done', 'abandoned', 'cancelled']);
const STATUS: Record<string, string> = { now: 'done', later: 'parked', drop: 'abandoned', rescue: 'rescued' };
const DELIVERY_STATUSES = new Set(['delivered', 'failed', 'opened']);

const nowIso = () => new Date().toISOString();

function requireText(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new BadRequestError(`${name} must be a non-empty string`);
  return value;
}

function getItem(sql: SqlDb, itemId: string): Item | undefined {
  return sql.prepare('SELECT * FROM items WHERE id = ?').get<Item>(itemId);
}

function getWindow(sql: SqlDb, windowId: string): Window | undefined {
  return sql.prepare('SELECT * FROM windows WHERE id = ?').get<Window>(windowId);
}

function normalizePatch(patch: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined || key === 'updated_at') continue;
    if (!ITEM_COLUMNS.has(key)) throw new BadRequestError(`cannot update item column ${key}`);
    if (TIMESTAMP_COLUMNS.has(key)) out[key] = timestampOrNull(value as string | Date | number | null);
    else if (key === 'constraints_json' || key === 'behavior_source') {
      out[key] = typeof value === 'string' || value === null ? value : JSON.stringify(value);
    } else out[key] = value;
  }
  return out;
}

function upsertSourceLink(sql: SqlDb, itemId: string, source: SourceIdentity, at: string): void {
  sql
    .prepare(
      `INSERT INTO source_links (id, item_id, source_type, source_id, source_revision, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(source_type, source_id) DO UPDATE SET
         item_id = excluded.item_id,
         source_revision = excluded.source_revision,
         updated_at = excluded.updated_at`,
    )
    .run(crypto.randomUUID(), itemId, source.type, source.id, source.revision ?? null, at, at);
}

function serializeSource(source: BehaviorSource | undefined): string | null {
  return source ? JSON.stringify(source) : null;
}

function sourceAsBehaviorSource(source: SourceIdentity | undefined): BehaviorSource | undefined {
  if (!source) return undefined;
  const out: BehaviorSource = { type: source.type, objectId: source.id };
  if (source.revision !== undefined) out.revision = source.revision;
  return out;
}

export class UserStore {
  constructor(private readonly storage: DbStorage) {
    initSchema(storage.sql);
  }

  capture(input: CaptureInput): CaptureResult {
    const rawText = requireText(input.rawText, 'rawText').trim();
    const values = captureValues({
      rawText,
      sourceType: input.sourceType,
      category: input.category,
      dueAt: input.dueAt ? new Date(input.dueAt) : null,
      estMinutes: input.estMinutes,
    });
    const title = input.title?.trim() || values.title;
    const dueAt = timestampOrNull(input.dueAt ?? null);
    const eventSource = input.behaviorSource ?? sourceAsBehaviorSource(input.source);
    // 生效聚合 ID 必须在幂等摘要之前确定：带返回 ID 的重试命中，省略后重新生成则冲突。
    const itemId = input.itemId ?? crypto.randomUUID();
    const event: BehaviorEventSpec = {
      eventId: input.eventId,
      aggregateType: 'item',
      aggregateId: itemId,
      kind: 'item.created',
      authority: input.authority ?? 'user_behavior',
      occurredAt: input.occurredAt,
      source: eventSource,
      scope: input.scope,
      payload: {
        item_id: itemId,
        category: values.category,
        status: values.status,
        source_type: values.sourceType,
        due_at: dueAt,
        importance: values.importance,
        urgency: values.urgency,
        abandon_cost: values.abandonCost,
        est_minutes: values.estMinutes,
      },
      content: {
        rawText,
        title,
        sourceType: values.sourceType,
        category: values.category,
        dueAt,
        estMinutes: values.estMinutes,
        source: input.source ?? null,
      },
      result: { item_id: itemId, status: values.status },
    };

    return this.storage.transaction(() => {
      const sql = this.storage.sql;
      const replay = replayEvent<{ item_id: string; status: string }>(sql, input.eventId, event);
      if (replay) {
        const item = getItem(sql, replay.item_id);
        return item
          ? {
              eventId: replay.eventId,
              cursor: replay.cursor,
              revision: replay.revision,
              item,
              item_id: replay.item_id,
              status: replay.status,
            }
          : {
              eventId: replay.eventId,
              cursor: replay.cursor,
              revision: replay.revision,
              item: null,
              item_id: replay.item_id,
              status: replay.status,
            };
      }

      const at = nowIso();
      sql
        .prepare(
          `INSERT INTO items
            (id, title, raw_text, source_type, category, status, due_at, importance, urgency, abandon_cost,
             est_minutes, constraints_json, behavior_source, created_at, updated_at, closed_at, muted_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, NULL, NULL)`,
        )
        .run(
          itemId,
          title,
          rawText,
          values.sourceType,
          values.category,
          values.status,
          dueAt,
          values.importance,
          values.urgency,
          values.abandonCost,
          values.estMinutes,
          serializeSource(eventSource),
          at,
          at,
        );

      if (input.source) upsertSourceLink(sql, itemId, input.source, at);
      const appended = appendEvent(sql, event);
      const item = getItem(sql, itemId);
      if (!item) throw new Error('capture did not persist item');
      return { ...appended, item, item_id: itemId, status: values.status };
    });
  }

  updateItem(input: UpdateItemInput): UpdateItemResult {
    const patch = normalizePatch(input.patch);
    const keys = Object.keys(patch);
    if (!keys.length) throw new BadRequestError('nothing to update');
    const payload: Record<string, unknown> = { item_id: input.itemId };
    for (const key of keys) {
      if (key !== 'raw_text' && key !== 'updated_at') payload[key] = patch[key];
    }
    const event: BehaviorEventSpec = {
      eventId: input.eventId,
      aggregateType: 'item',
      aggregateId: input.itemId,
      kind: 'item.updated',
      authority: input.authority ?? 'user_behavior',
      occurredAt: input.occurredAt,
      source: input.behaviorSource,
      scope: input.scope,
      payload,
      content: patch,
      result: { item_id: input.itemId },
    };

    return this.storage.transaction(() => {
      const sql = this.storage.sql;
      const replay = replayEvent<{ item_id: string }>(sql, input.eventId, event);
      if (replay) {
        const item = getItem(sql, replay.item_id);
        return item
          ? { eventId: replay.eventId, cursor: replay.cursor, revision: replay.revision, item, item_id: replay.item_id }
          : { eventId: replay.eventId, cursor: replay.cursor, revision: replay.revision, item: null, item_id: replay.item_id };
      }

      const before = getItem(sql, input.itemId);
      if (!before) return { item: null, item_id: input.itemId };

      const at = nowIso();
      sql
        .prepare(
          `UPDATE items SET ${keys.map((key) => `"${key}" = ?`).join(', ')}, updated_at = ? WHERE id = ?`,
        )
        .run(...keys.map((key) => patch[key] as string | number | null), at, input.itemId);
      const item = getItem(sql, input.itemId);
      if (!item) throw new Error('update did not persist item');

      const appended = appendEvent(sql, event);
      return { ...appended, item, item_id: input.itemId };
    });
  }

  deleteItem(input: DeleteItemInput): DeleteItemResult {
    const event: BehaviorEventSpec = {
      eventId: input.eventId,
      aggregateType: 'item',
      aggregateId: input.itemId,
      kind: 'item.deleted',
      authority: input.authority ?? 'user_behavior',
      occurredAt: input.occurredAt,
      source: input.behaviorSource,
      scope: input.scope,
      tombstone: true,
      result: { item_id: input.itemId, status: 'deleted' },
    };
    return this.storage.transaction(() => {
      const sql = this.storage.sql;
      const replay = replayEvent<{ item_id: string; status: string }>(sql, input.eventId, event);
      if (replay) {
        return { eventId: replay.eventId, cursor: replay.cursor, revision: replay.revision, deleted: true };
      }
      if (!getItem(sql, input.itemId)) return { deleted: false };

      const appended = appendEvent(sql, event);
      sql.prepare('DELETE FROM items WHERE id = ?').run(input.itemId);
      return { ...appended, deleted: true };
    });
  }

  openWindow(input: OpenWindowInput): OpenWindowResult {
    const windowId = input.windowId ?? crypto.randomUUID();
    const startAt = timestamp(input.windowStart);
    const endAt = timestamp(input.windowEnd);
    const fitScore = input.fitScore === undefined || input.fitScore === null ? null : Number(input.fitScore);
    if (fitScore !== null && !Number.isFinite(fitScore)) throw new BadRequestError('fitScore must be a number');
    const status = input.status ?? 'served';
    const event: BehaviorEventSpec = {
      eventId: input.eventId,
      aggregateType: 'window',
      aggregateId: windowId,
      kind: 'window.created',
      authority: input.authority ?? 'system_fact',
      occurredAt: input.occurredAt,
      source: input.behaviorSource,
      scope: input.scope,
      payload: {
        item_id: input.itemId,
        context_id: input.contextId ?? null,
        window_start: startAt,
        window_end: endAt,
        fit_score: fitScore,
        reason_code: input.reasonCode,
        reason_text: input.reasonText,
        status,
      },
      content: {
        itemId: input.itemId,
        contextId: input.contextId ?? null,
        windowStart: startAt,
        windowEnd: endAt,
        fitScore,
        reasonCode: input.reasonCode,
        reasonText: input.reasonText,
        status,
      },
      result: { window_id: windowId, item_id: input.itemId },
    };

    return this.storage.transaction(() => {
      const sql = this.storage.sql;
      const replay = replayEvent<{ window_id: string; item_id: string }>(sql, input.eventId, event);
      if (replay) {
        const window = getWindow(sql, replay.window_id);
        return window
          ? {
              eventId: replay.eventId,
              cursor: replay.cursor,
              revision: replay.revision,
              window,
              window_id: replay.window_id,
              item_id: replay.item_id,
            }
          : {
              eventId: replay.eventId,
              cursor: replay.cursor,
              revision: replay.revision,
              window: null,
              window_id: replay.window_id,
              item_id: replay.item_id,
            };
      }

      const item = getItem(sql, input.itemId);
      if (!item) throw new NotFoundError('item not found');
      if (TERMINAL_STATUSES.has(item.status)) throw new ConflictError(`item is already terminal: ${item.status}`);

      const at = nowIso();
      sql
        .prepare(
          `INSERT INTO windows
            (id, item_id, context_id, start_at, end_at, fit_score, reason_code, reason_text, status, created_at, expired_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
        )
        .run(windowId, input.itemId, input.contextId ?? null, startAt, endAt, fitScore, input.reasonCode, input.reasonText, status, at);
      const window = getWindow(sql, windowId);
      if (!window) throw new Error('openWindow did not persist window');

      const appended = appendEvent(sql, event);
      return { ...appended, window, window_id: windowId, item_id: input.itemId };
    });
  }

  createNudge(input: CreateNudgeInput): CreateNudgeResult {
    if (!Array.isArray(input.options)) throw new BadRequestError('options must be an array');
    const nudgeId = input.nudgeId ?? crypto.randomUUID();
    const intensity = Number.isFinite(Number(input.intensity)) ? Number(input.intensity) : 1;
    const scheduledAt = timestampOrNull(input.scheduledAt ?? null);
    const event: BehaviorEventSpec = {
      eventId: input.eventId,
      aggregateType: 'nudge',
      aggregateId: nudgeId,
      kind: 'nudge.created',
      authority: input.authority ?? 'system_fact',
      occurredAt: input.occurredAt,
      source: input.behaviorSource,
      scope: input.scope,
      payload: {
        item_id: input.itemId,
        window_id: input.windowId ?? null,
        channel: input.channel,
        intensity,
      },
      content: {
        itemId: input.itemId,
        windowId: input.windowId ?? null,
        channel: input.channel,
        title: input.title,
        body: input.body,
        intensity,
        options: input.options,
        scheduledAt,
      },
      result: { nudge_id: nudgeId, item_id: input.itemId },
    };

    return this.storage.transaction(() => {
      const sql = this.storage.sql;
      const replay = replayEvent<{ nudge_id: string; item_id: string }>(sql, input.eventId, event);
      if (replay) {
        return { eventId: replay.eventId, cursor: replay.cursor, revision: replay.revision, nudgeId: replay.nudge_id };
      }

      const item = getItem(sql, input.itemId);
      if (!item) throw new NotFoundError('item not found');
      if (TERMINAL_STATUSES.has(item.status)) throw new ConflictError(`item is already terminal: ${item.status}`);

      const at = nowIso();
      sql
        .prepare(
          `INSERT INTO nudges
            (id, item_id, window_id, template_id, intensity, channel, title, body, status, scheduled_at, sent_at, opened_at, created_at)
           VALUES (?, ?, ?, NULL, ?, ?, ?, ?, 'scheduled', ?, NULL, NULL, ?)`,
        )
        .run(nudgeId, input.itemId, input.windowId ?? null, intensity, input.channel, input.title, input.body, scheduledAt, at);

      const insertOption = sql.prepare(
        `INSERT INTO nudge_options (id, nudge_id, option_code, label, action_type, action_payload, sort_order)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      input.options.forEach((option, index) => {
        insertOption.run(
          crypto.randomUUID(),
          nudgeId,
          option.code,
          option.label,
          option.actionType,
          option.actionPayload === undefined ? null : JSON.stringify(option.actionPayload),
          option.sortOrder ?? index,
        );
      });

      const appended = appendEvent(sql, event);
      return { ...appended, nudgeId };
    });
  }

  decide(input: DecideInput): DecideResult {
    const status = STATUS[input.decision];
    if (!status) throw new BadRequestError(`invalid decision: ${input.decision}`);
    const reason = input.reason ?? '';
    const decisionId = input.decisionId ?? crypto.randomUUID();
    const event: BehaviorEventSpec = {
      eventId: input.eventId,
      aggregateType: 'decision',
      aggregateId: decisionId,
      kind: 'decision.recorded',
      authority: input.authority ?? 'user_behavior',
      occurredAt: input.occurredAt,
      source: input.behaviorSource,
      scope: input.scope,
      payload: { item_id: input.itemId, decision: input.decision, status },
      content: {
        itemId: input.itemId,
        decision: input.decision,
        reason,
        nudgeId: input.nudgeId ?? null,
        optionId: input.optionId ?? null,
      },
      result: { decision_id: decisionId, item_id: input.itemId, status },
    };

    return this.storage.transaction(() => {
      const sql = this.storage.sql;
      const replay = replayEvent<{ decision_id: string; item_id: string; status: string }>(sql, input.eventId, event);
      if (replay) {
        return {
          eventId: replay.eventId,
          cursor: replay.cursor,
          revision: replay.revision,
          status: replay.status,
          decisionId: replay.decision_id,
        };
      }

      const item = getItem(sql, input.itemId);
      if (!item) throw new NotFoundError('item not found');
      if (TERMINAL_STATUSES.has(item.status)) throw new ConflictError(`item is already terminal: ${item.status}`);

      const now = new Date();
      const at = now.toISOString();
      sql
        .prepare(
          `INSERT INTO decisions (id, item_id, nudge_id, option_id, decision, reason, effect_metrics, decided_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          decisionId,
          input.itemId,
          input.nudgeId ?? null,
          input.optionId ?? null,
          input.decision,
          reason,
          JSON.stringify({ decision: input.decision, reason }),
          at,
        );

      if (input.decision === 'later') {
        sql
          .prepare("UPDATE items SET status = 'parked', updated_at = ? WHERE id = ?")
          .run(new Date(now.getTime() + 1).toISOString(), input.itemId);
      } else {
        sql
          .prepare('UPDATE items SET status = ?, closed_at = ? WHERE id = ?')
          .run(status, input.decision === 'now' || input.decision === 'drop' ? at : null, input.itemId);
      }

      const appended = appendEvent(sql, event);
      return { ...appended, status, decisionId };
    });
  }

  recordFeedback(input: FeedbackInput): FeedbackResult {
    const feedbackType = input.feedbackType ?? 'implicit';
    const rating = input.rating === undefined || input.rating === null ? null : Number(input.rating);
    if (rating !== null && !Number.isFinite(rating)) throw new BadRequestError('rating must be a number');
    const comment = input.comment ?? null;
    const feedbackId = input.feedbackId ?? crypto.randomUUID();
    const event: BehaviorEventSpec = {
      eventId: input.eventId,
      aggregateType: 'feedback',
      aggregateId: feedbackId,
      kind: 'feedback.recorded',
      authority: input.authority ?? 'user_behavior',
      occurredAt: input.occurredAt,
      source: input.behaviorSource,
      scope: input.scope,
      payload: { decision_id: input.decisionId ?? null, feedback_type: feedbackType, rating },
      content: { decisionId: input.decisionId ?? null, feedbackType, rating, comment },
      result: { feedback_id: feedbackId, decision_id: input.decisionId ?? null },
    };

    return this.storage.transaction(() => {
      const sql = this.storage.sql;
      const replay = replayEvent<{ feedback_id: string; decision_id: string | null }>(sql, input.eventId, event);
      if (replay) {
        return {
          eventId: replay.eventId,
          cursor: replay.cursor,
          revision: replay.revision,
          feedbackId: replay.feedback_id,
        };
      }

      const at = nowIso();
      sql
        .prepare(
          `INSERT INTO feedback (id, decision_id, feedback_type, rating, comment, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(feedbackId, input.decisionId ?? null, feedbackType, rating, comment, at);

      const appended = appendEvent(sql, event);
      return { ...appended, feedbackId };
    });
  }

  recordDelivery(input: DeliveryInput): DeliveryResult {
    const status = input.status ?? 'delivered';
    if (!DELIVERY_STATUSES.has(status)) throw new BadRequestError(`invalid delivery status: ${status}`);
    const kind = status === 'failed' ? 'nudge.delivery_failed' : status === 'opened' ? 'nudge.opened' : 'nudge.delivered';
    const deliveredAt = input.occurredAt === undefined ? null : timestamp(input.occurredAt);
    // 幂等信封只取输入字段；nudge 的 item_id/实际 channel 需要查库，不能参与 replay 前的摘要。
    const idempotency: EventEnvelopeInput = {
      aggregateType: 'nudge',
      aggregateId: input.nudgeId,
      kind,
      authority: 'delivery_receipt',
      source: input.behaviorSource,
      scope: input.scope,
      payload: {
        nudge_id: input.nudgeId,
        channel: input.channel ?? null,
        status,
        receipt_id: input.receiptId ?? null,
      },
      content: {
        nudgeId: input.nudgeId,
        status,
        channel: input.channel ?? null,
        deliveredAt,
        receiptId: input.receiptId ?? null,
      },
    };
    const baseEvent: BehaviorEventSpec = {
      eventId: input.eventId,
      ...idempotency,
      idempotency,
      occurredAt: deliveredAt ?? undefined,
      result: { nudge_id: input.nudgeId, status },
    };

    return this.storage.transaction(() => {
      const sql = this.storage.sql;
      const replay = replayEvent<{ nudge_id: string; status: string }>(sql, input.eventId, baseEvent);
      if (replay) {
        return { eventId: replay.eventId, cursor: replay.cursor, revision: replay.revision, status: replay.status };
      }

      const nudge = sql
        .prepare('SELECT id, channel, item_id FROM nudges WHERE id = ?')
        .get<{ id: string; channel: string; item_id: string }>(input.nudgeId);
      if (!nudge) throw new NotFoundError('nudge not found');

      const occurredAt = deliveredAt ?? nowIso();
      const event: BehaviorEventSpec = {
        ...baseEvent,
        occurredAt,
        payload: {
          item_id: nudge.item_id,
          channel: input.channel ?? nudge.channel,
          status,
          receipt_id: input.receiptId ?? null,
        },
      };

      if (status === 'delivered') {
        sql.prepare('UPDATE nudges SET sent_at = COALESCE(sent_at, ?) WHERE id = ?').run(occurredAt, input.nudgeId);
      } else if (status === 'opened') {
        sql
          .prepare('UPDATE nudges SET sent_at = COALESCE(sent_at, ?), opened_at = COALESCE(opened_at, ?) WHERE id = ?')
          .run(occurredAt, occurredAt, input.nudgeId);
      }

      const appended = appendEvent(sql, event);
      return { ...appended, status };
    });
  }

  cancelFromSource(input: CancelFromSourceInput): CancelFromSourceResult {
    const source = input.source;
    if (!source || typeof source.type !== 'string' || typeof source.id !== 'string' || !source.type || !source.id) {
      throw new BadRequestError('source type and id are required');
    }
    const eventSource = input.behaviorSource ?? sourceAsBehaviorSource(source);
    // 只用输入字段构造幂等信封；source_links/item 是 domain 查询，必须放在 replay 之后。
    const idempotency: EventEnvelopeInput = {
      aggregateType: 'item',
      aggregateId: input.itemId ?? `source:${source.type}:${source.id}`,
      kind: 'item.cancelled',
      authority: input.authority ?? 'system_fact',
      source: eventSource,
      scope: input.scope,
      payload: {
        source_type: source.type,
        source_id: source.id,
        source_revision: source.revision ?? null,
      },
      content: { source, itemId: input.itemId ?? null },
    };
    const baseEvent: BehaviorEventSpec = {
      eventId: input.eventId,
      ...idempotency,
      idempotency,
      occurredAt: input.occurredAt,
      result: { item_id: input.itemId ?? null, status: 'cancelled' },
    };

    return this.storage.transaction(() => {
      const sql = this.storage.sql;
      const replay = replayEvent<{ item_id: string | null; status: string }>(sql, input.eventId, baseEvent);
      if (replay) {
        return { eventId: replay.eventId, cursor: replay.cursor, revision: replay.revision, cancelled: true };
      }

      const link = sql
        .prepare('SELECT item_id FROM source_links WHERE source_type = ? AND source_id = ?')
        .get<{ item_id: string }>(source.type, source.id);
      if (!link) return { cancelled: false, reason: 'source_not_found' };
      if (input.itemId && input.itemId !== link.item_id) {
        throw new ConflictError('source link points to a different item');
      }

      const item = getItem(sql, link.item_id);
      if (!item) return { cancelled: false, reason: 'item_gone' };
      if (item.status === 'cancelled') return { cancelled: true };
      if (item.status === 'done' || item.status === 'abandoned') return { cancelled: false, reason: 'terminal' };

      const at = nowIso();
      sql
        .prepare("UPDATE items SET status = 'cancelled', closed_at = ?, updated_at = ? WHERE id = ?")
        .run(at, at, link.item_id);
      sql
        .prepare("UPDATE windows SET status = 'cancelled' WHERE item_id = ? AND status IN ('candidate', 'served')")
        .run(link.item_id);
      sql
        .prepare("UPDATE nudges SET status = 'cancelled' WHERE item_id = ? AND status = 'scheduled'")
        .run(link.item_id);

      const event: BehaviorEventSpec = {
        ...baseEvent,
        aggregateId: link.item_id,
        result: { item_id: link.item_id, status: 'cancelled' },
      };
      const appended = appendEvent(sql, event);
      return { ...appended, cancelled: true };
    });
  }
}
