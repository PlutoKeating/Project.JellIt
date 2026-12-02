// 每用户领域写入口。所有方法都在一个 SQLite 事务里完成：
// 先查 event_id 重放，再写领域状态，最后追加事件、推进修订与 outbox。
// 路由和 Jennifer agent 只能经这些方法改事项，不直接写 DO 表。
import { captureValues } from '../services/capture';
import { computeWindow } from '../services/window-engine';
import { draft } from '../services/brain';
import { inQuietHours } from '../services/escalation';
import { rhythmForRow } from '../services/rhythm';
import { initSchema, SCHEMA_VERSION } from '../do/schema';
import { exportDump as dumpUserStore, importDump as restoreUserStore, type UserDump } from '../do/dump';
import {
  handoff as acceptHandoff,
  handoffRestoreBlocked,
  markHandoffUserEdited,
  nudgeOrigin,
  privacyDeleteHandoff as deleteHandoffFromSource,
  purgeItemFreeText,
  recordItemDeletedTombstone,
  readBehaviorEvents,
  readBehaviorSnapshot,
  readHandoffReceipt,
  type BehaviorEventPage,
  type BehaviorSnapshot,
  type HandoffDeleteInput,
  type HandoffInput,
  type HandoffReceipt,
} from '../do/behavior';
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

export interface ItemWithReason extends Item {
  reason_text: string | null;
}

export type NudgeOrigin = ReturnType<typeof nudgeOrigin>;
export interface WindowClaim {
  itemId: string;
  updatedAt: string;
  origin: NudgeOrigin;
  reasonCode: string;
  local: boolean;
  expires: number;
}

export interface GuardrailValues {
  quiet_hours_start: string;
  quiet_hours_end: string;
  max_nudge_budget: number;
  privacy_scope: Record<string, boolean>;
}

export interface RhythmRecord {
  category: string;
  due_offsets: { days_before: number; max_nudges: number }[];
  cooldown_hours: number;
  agent_managed: boolean;
}

export interface MemoryRecord {
  id: string;
  key: string | null;
  memory_type: string;
  content: string;
  scope: string;
  salience: Record<string, unknown>;
  expires_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface MemoryFilter {
  type?: string;
  key?: string;
  scope?: string;
}

export interface StepInput {
  title: string;
  est_minutes?: number;
  step_order?: number;
}

export interface StepRecord {
  id: string;
  item_id: string;
  step_order: number;
  title: string;
  est_minutes: number;
  status: string;
  created_at: string;
  done_at: string | null;
}

export interface ActionRecord {
  id: string;
  session_id: string | null;
  tool: string;
  args: Record<string, unknown> | null;
  before: unknown;
  after: unknown;
  status: string;
  created_at: string;
  reverted_at: string | null;
}

export interface DecisionRecord {
  id: string;
  item_id: string | null;
  decision: string;
  reason: string;
  decided_at: string;
}

export interface ProfileRecord {
  nickname: string | null;
  timezone: string;
}

const DEFAULT_PRIVACY_SCOPE: Record<string, boolean> = { calendar: true, weather: true, coarse_location: true };
const DEFAULT_QUIET_START = '23:30';
const DEFAULT_QUIET_END = '08:30';
const DEFAULT_MAX_NUDGE_BUDGET = 3;
const MEMORY_TYPES = new Set(['preference', 'fact', 'event', 'lesson']);

function parseJson<T>(text: string | null | undefined, fallback: T): T {
  if (!text) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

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
const SAFE_UPDATE_EVENT_FIELDS = new Set([
  'status',
  'due_at',
  'category',
  'importance',
  'urgency',
  'abandon_cost',
  'est_minutes',
]);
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
    const payload: Record<string, unknown> = { item_id: input.itemId, changed_fields: keys };
    for (const key of keys) {
      if (SAFE_UPDATE_EVENT_FIELDS.has(key)) payload[key] = patch[key];
    }
    if (keys.includes('muted_at')) payload.muted = patch.muted_at !== null;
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
      // 用户改过的 title/due_at 归 JellIt 所有，来源修订不得覆盖。
      markHandoffUserEdited(sql, input.itemId, keys);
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
      purgeItemFreeText(sql, input.itemId);
      recordItemDeletedTombstone(sql, input.itemId, nowIso());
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

      if (input.decisionId) {
        const parent = sql.prepare('SELECT 1 AS present FROM decisions WHERE id = ?').get(input.decisionId);
        if (!parent) throw new NotFoundError('decision not found');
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

  // ---- 路由/服务读取（读不写行为事件） ----

  getItem(itemId: string): Item | null {
    return getItem(this.storage.sql, itemId) ?? null;
  }

  /** agent 撤销删除时恢复原行（事务外重新插入，不写行为事件）。隐私删除的墓碑来源不可复活。 */
  restoreItem(item: Item): Item {
    return this.storage.transaction(() => {
      if (handoffRestoreBlocked(this.storage.sql, item.behavior_source)) {
        throw new ConflictError('handoff source was deleted; restore refused');
      }
      this.storage.sql
        .prepare(
          `INSERT OR REPLACE INTO items
            (id, title, raw_text, source_type, category, status, due_at, importance, urgency, abandon_cost,
             est_minutes, constraints_json, behavior_source, created_at, updated_at, closed_at, muted_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          item.id,
          item.title,
          item.raw_text,
          item.source_type,
          item.category,
          item.status,
          item.due_at,
          item.importance,
          item.urgency,
          item.abandon_cost,
          item.est_minutes,
          item.constraints_json,
          item.behavior_source,
          item.created_at,
          item.updated_at,
          item.closed_at,
          item.muted_at,
        );
      return item;
    });
  }

  listItems(status?: string): ItemWithReason[] {
    const sql = this.storage.sql;
    const rows = status
      ? sql.prepare('SELECT * FROM items WHERE status = ? ORDER BY created_at DESC').all<Item>(status)
      : sql.prepare('SELECT * FROM items ORDER BY created_at DESC').all<Item>();
    return rows.map((item) => ({ ...item, reason_text: latestWindowReason(sql, item.id) }));
  }

  latestWindow(itemId: string): Window | null {
    return (
      this.storage.sql
        .prepare('SELECT * FROM windows WHERE item_id = ? ORDER BY created_at DESC LIMIT 1')
        .get<Window>(itemId) ?? null
    );
  }

  getNudgeOrigin(itemId: string): NudgeOrigin {
    const item = this.getItem(itemId);
    return item ? nudgeOrigin(this.storage.sql, item) : { kind: 'blocked' };
  }

  // One synchronous DO turn after the network check: competing app/API calls cannot both claim.
  claimWindow(input: WindowClaim) {
    const item = this.getItem(input.itemId);
    const now = new Date();
    if (!item || input.expires <= +now || item.updated_at !== input.updatedAt || item.muted_at || item.closed_at ||
        !['parked', 'window_candidate', 'nudged'].includes(item.status)) return null;
    const origin = nudgeOrigin(this.storage.sql, item);
    if (origin.kind === 'blocked' || origin.kind !== input.origin.kind || (origin.kind === 'sayit' &&
        (input.origin.kind !== 'sayit' || origin.id !== input.origin.id || origin.revision !== input.origin.revision))) return null;
    const guards = this.readGuardrails();
    if (inQuietHours(now, guards.quiet_hours_start, guards.quiet_hours_end, this.readProfile().timezone)) return null;
    const rhythm = rhythmForRow(item.category, this.readRhythm(item.category));
    if (this.recentLaterDecisions([item.id], new Date(+now - rhythm.cooldownHours * 3600_000).toISOString()).length) return null;
    const result = computeWindow({ ...item, dueAt: item.due_at ? new Date(item.due_at) : null }, {
      now, rhythm, contextFeatures: input.local ? { sunny: input.reasonCode === 'weather' } : this.latestContext() ?? {},
    });
    if (result.reasonCode !== input.reasonCode) return null;
    // The Worker can prove deadlines. Weather/usage for a delegated item need a fresh device signal;
    // neither an old context snapshot nor category alone is evidence of a current opportunity.
    if (origin.kind === 'sayit' && !(['due_soon', 'overdue'].includes(result.reasonCode) ||
        (input.local && ['weather', 'usage_state'].includes(result.reasonCode)))) return null;
    let window = this.latestWindow(item.id);
    if (!window || window.expired_at || !['candidate', 'served'].includes(window.status) || Date.parse(window.end_at) <= +now) {
      window = this.openWindow({ itemId: item.id, windowStart: now, windowEnd: result.windowEnd, fitScore: result.fitScore,
        reasonCode: result.reasonCode, reasonText: result.reasonText }).window;
    }
    if (!window || Date.parse(window.start_at) > +now || this.findNudgeByWindow(window.id)) return null;
    const { title, body, options } = draft(item, result);
    this.createNudge({ itemId: item.id, windowId: window.id, channel: input.local ? 'local' : 'push', title, body, options });
    this.updateItem({ itemId: item.id, patch: { status: 'nudged' }, authority: 'system_fact' });
    return { item_id: item.id, title, body };
  }

  countNudgesForItem(itemId: string): number {
    return Number(
      this.storage.sql.prepare('SELECT count(*) AS c FROM nudges WHERE item_id = ?').get<{ c: number }>(itemId)?.c ?? 0,
    );
  }

  findNudgeByWindow(windowId: string): { id: string } | null {
    return (
      this.storage.sql
        .prepare('SELECT id FROM nudges WHERE window_id = ? ORDER BY created_at DESC LIMIT 1')
        .get<{ id: string }>(windowId) ?? null
    );
  }

  recentLaterDecisions(itemIds: string[], sinceIso: string): { item_id: string; decided_at: string }[] {
    if (!itemIds.length) return [];
    const placeholders = itemIds.map(() => '?').join(', ');
    return this.storage.sql
      .prepare(
        `SELECT item_id, decided_at FROM decisions
         WHERE decision = 'later' AND item_id IN (${placeholders}) AND decided_at > ?
         ORDER BY decided_at DESC`,
      )
      .all<{ item_id: string; decided_at: string }>(...itemIds, sinceIso);
  }

  recentDecisions(sinceIso: string, limit = 50): DecisionRecord[] {
    return this.storage.sql
      .prepare(
        `SELECT id, item_id, decision, reason, decided_at FROM decisions
         WHERE decided_at > ? ORDER BY decided_at DESC LIMIT ?`,
      )
      .all<DecisionRecord>(sinceIso, limit);
  }

  countFeedback(sinceIso: string, feedbackType?: string): number {
    const row = feedbackType
      ? this.storage.sql
          .prepare('SELECT count(*) AS c FROM feedback WHERE created_at > ? AND feedback_type = ?')
          .get<{ c: number }>(sinceIso, feedbackType)
      : this.storage.sql
          .prepare('SELECT count(*) AS c FROM feedback WHERE created_at > ?')
          .get<{ c: number }>(sinceIso);
    return Number(row?.c ?? 0);
  }

  listSteps(itemId: string): StepRecord[] {
    return this.storage.sql
      .prepare('SELECT * FROM item_steps WHERE item_id = ? ORDER BY step_order ASC')
      .all<StepRecord>(itemId);
  }

  replaceSteps(itemId: string, steps: StepInput[]): StepRecord[] {
    return this.storage.transaction(() => {
      const sql = this.storage.sql;
      sql.prepare('DELETE FROM item_steps WHERE item_id = ?').run(itemId);
      const at = nowIso();
      const insert = sql.prepare(
        `INSERT INTO item_steps (id, item_id, step_order, title, est_minutes, status, action_payload, created_at, done_at)
         VALUES (?, ?, ?, ?, ?, 'pending', NULL, ?, NULL)`,
      );
      steps.forEach((step, index) => {
        insert.run(
          crypto.randomUUID(),
          itemId,
          step.step_order ?? index,
          step.title,
          Number.isFinite(Number(step.est_minutes)) ? Math.max(1, Number(step.est_minutes)) : 5,
          at,
        );
      });
      return this.listSteps(itemId);
    });
  }

  readGuardrails(): GuardrailValues {
    const sql = this.storage.sql;
    const rows = sql.prepare('SELECT key, value FROM guardrails').all<{ key: string; value: string }>();
    const map = new Map(rows.map((r) => [r.key, r.value]));
    return {
      quiet_hours_start: map.get('quiet_hours_start') ?? DEFAULT_QUIET_START,
      quiet_hours_end: map.get('quiet_hours_end') ?? DEFAULT_QUIET_END,
      max_nudge_budget: Number(map.get('max_nudge_budget') ?? DEFAULT_MAX_NUDGE_BUDGET),
      privacy_scope: { ...DEFAULT_PRIVACY_SCOPE, ...parseJson(map.get('privacy_scope'), {}) },
    };
  }

  writeGuardrails(patch: Partial<GuardrailValues>): GuardrailValues {
    return this.storage.transaction(() => {
      const sql = this.storage.sql;
      const at = nowIso();
      const upsert = sql.prepare(
        `INSERT INTO guardrails (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      );
      if (patch.quiet_hours_start !== undefined) upsert.run('quiet_hours_start', patch.quiet_hours_start, at);
      if (patch.quiet_hours_end !== undefined) upsert.run('quiet_hours_end', patch.quiet_hours_end, at);
      if (patch.max_nudge_budget !== undefined) upsert.run('max_nudge_budget', String(patch.max_nudge_budget), at);
      if (patch.privacy_scope !== undefined) upsert.run('privacy_scope', JSON.stringify(patch.privacy_scope), at);
      return this.readGuardrails();
    });
  }

  readRhythm(category: string): RhythmRecord | null {
    const row = this.storage.sql
      .prepare('SELECT * FROM rhythm WHERE category = ?')
      .get<{ category: string; due_offsets: string; cooldown_hours: number; agent_managed: number }>(category);
    if (!row) return null;
    return {
      category: row.category,
      due_offsets: parseJson(row.due_offsets, []),
      cooldown_hours: Number(row.cooldown_hours),
      agent_managed: row.agent_managed !== 0,
    };
  }

  writeRhythm(category: string, policy: { due_offsets: { days_before: number; max_nudges: number }[]; cooldown_hours: number }): RhythmRecord {
    return this.storage.transaction(() => {
      const at = nowIso();
      this.storage.sql
        .prepare(
          `INSERT INTO rhythm (category, due_offsets, cooldown_hours, agent_managed, created_at, updated_at)
           VALUES (?, ?, ?, 1, ?, ?)
           ON CONFLICT(category) DO UPDATE SET
             due_offsets = excluded.due_offsets,
             cooldown_hours = excluded.cooldown_hours,
             agent_managed = excluded.agent_managed,
             updated_at = excluded.updated_at`,
        )
        .run(category, JSON.stringify(policy.due_offsets), policy.cooldown_hours, at, at);
      const saved = this.readRhythm(category);
      if (!saved) throw new Error('rhythm did not persist');
      return saved;
    });
  }

  ingestSignal(input: { signalType: string; payload: Record<string, unknown>; occurredAt: Date | string }): void {
    const at = nowIso();
    this.storage.sql
      .prepare(
        `INSERT INTO signals (id, source_id, signal_type, payload, confidence, occurred_at, ingested_at)
         VALUES (?, NULL, ?, ?, NULL, ?, ?)`,
      )
      .run(
        crypto.randomUUID(),
        input.signalType,
        JSON.stringify(input.payload ?? {}),
        timestamp(input.occurredAt),
        at,
      );
  }

  latestContext(): Record<string, unknown> | null {
    const row = this.storage.sql
      .prepare('SELECT context_features FROM context_snapshots ORDER BY computed_at DESC LIMIT 1')
      .get<{ context_features: string }>();
    return row ? parseJson(row.context_features, null) : null;
  }

  listMemories(filter: MemoryFilter = {}): MemoryRecord[] {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (filter.type) {
      where.push('memory_type = ?');
      params.push(filter.type);
    }
    if (filter.key) {
      where.push('key = ?');
      params.push(filter.key);
    }
    if (filter.scope) {
      where.push('scope = ?');
      params.push(filter.scope);
    }
    const sql = `SELECT * FROM agent_memories${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY updated_at DESC LIMIT 200`;
    return this.storage.sql
      .prepare(sql)
      .all<{ id: string; key: string | null; memory_type: string; content: string; scope: string; salience: string; expires_at: string | null; created_at: string; updated_at: string }>(...params)
      .map((row) => ({ ...row, salience: parseJson(row.salience, {}) }));
  }

  upsertMemory(input: {
    key?: string | null;
    memory_type?: string;
    content: string;
    scope?: string;
    salience?: { level?: number } | null;
    expires_at?: string | null;
  }): MemoryRecord {
    const content = String(input.content ?? '').trim();
    if (!content) throw new BadRequestError('content is required');
    const type = MEMORY_TYPES.has(input.memory_type ?? '') ? input.memory_type! : 'fact';
    const key = input.key ? String(input.key).trim() || null : null;
    const scope = input.scope ? String(input.scope) : 'global';
    const salience = input.salience ?? { level: 1 };
    const expiresAt = input.expires_at ?? null;
    return this.storage.transaction(() => {
      const sql = this.storage.sql;
      const at = nowIso();
      const existing = key
        ? sql.prepare('SELECT id FROM agent_memories WHERE key = ?').get<{ id: string }>(key)
        : undefined;
      if (existing) {
        sql
          .prepare(
            `UPDATE agent_memories SET memory_type = ?, content = ?, scope = ?, salience = ?, expires_at = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(type, content, scope, JSON.stringify(salience), expiresAt, at, existing.id);
        const row = sql.prepare('SELECT * FROM agent_memories WHERE id = ?').get<Record<string, unknown>>(existing.id);
        if (!row) throw new Error('memory update failed');
        return { ...row, salience } as unknown as MemoryRecord;
      }
      const id = crypto.randomUUID();
      sql
        .prepare(
          `INSERT INTO agent_memories (id, key, memory_type, content, scope, salience, expires_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, key, type, content, scope, JSON.stringify(salience), expiresAt, at, at);
      const row = sql.prepare('SELECT * FROM agent_memories WHERE id = ?').get<Record<string, unknown>>(id);
      if (!row) throw new Error('memory insert failed');
      return { ...row, salience } as unknown as MemoryRecord;
    });
  }

  restoreMemory(record: MemoryRecord): MemoryRecord {
    this.storage.sql
      .prepare(
        `INSERT OR REPLACE INTO agent_memories
          (id, key, memory_type, content, scope, salience, expires_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.key,
        record.memory_type,
        record.content,
        record.scope,
        JSON.stringify(record.salience ?? {}),
        record.expires_at,
        record.created_at,
        record.updated_at,
      );
    return record;
  }

  deleteMemory(target: { id?: string; key?: string }): MemoryRecord | null {
    return this.storage.transaction(() => {
      const sql = this.storage.sql;
      const row = target.id
        ? sql.prepare('SELECT * FROM agent_memories WHERE id = ?').get<Record<string, unknown>>(target.id)
        : target.key
          ? sql.prepare('SELECT * FROM agent_memories WHERE key = ?').get<Record<string, unknown>>(target.key)
          : undefined;
      if (!row) return null;
      sql.prepare('DELETE FROM agent_memories WHERE id = ?').run(String(row.id));
      return { ...row, salience: parseJson(row.salience as string, {}) } as unknown as MemoryRecord;
    });
  }

  recordAction(input: {
    sessionId?: string;
    tool: string;
    args: Record<string, unknown>;
    before: unknown;
    after: unknown;
  }): string {
    const id = crypto.randomUUID();
    this.storage.sql
      .prepare(
        `INSERT INTO agent_action_logs (id, session_id, tool, args, before, after, status, created_at, reverted_at)
         VALUES (?, ?, ?, ?, ?, ?, 'applied', ?, NULL)`,
      )
      .run(
        id,
        input.sessionId ?? null,
        input.tool,
        JSON.stringify(input.args ?? {}),
        input.before === undefined ? null : JSON.stringify(input.before),
        input.after === undefined ? null : JSON.stringify(input.after),
        nowIso(),
      );
    return id;
  }

  getAction(actionId: string): ActionRecord | null {
    const row = this.storage.sql
      .prepare('SELECT * FROM agent_action_logs WHERE id = ?')
      .get<{
        id: string;
        session_id: string | null;
        tool: string;
        args: string | null;
        before: string | null;
        after: string | null;
        status: string;
        created_at: string;
        reverted_at: string | null;
      }>(actionId);
    if (!row) return null;
    return {
      ...row,
      args: parseJson(row.args, {}),
      before: parseJson(row.before, null),
      after: parseJson(row.after, null),
    };
  }

  markAction(actionId: string, status: string): void {
    this.storage.sql
      .prepare('UPDATE agent_action_logs SET status = ?, reverted_at = ? WHERE id = ?')
      .run(status, status === 'reverted' ? nowIso() : null, actionId);
  }

  recordAgentCall(input: {
    sessionId?: string;
    provider?: string | null;
    model?: string | null;
    ok: boolean;
    degraded: boolean;
    latencyMs: number;
    promptTokens?: number | null;
    completionTokens?: number | null;
    totalTokens?: number | null;
    error?: string | null;
  }): void {
    this.storage.sql
      .prepare(
        `INSERT INTO agent_call_logs
          (id, session_id, provider, model, ok, degraded, latency_ms, prompt_tokens, completion_tokens, total_tokens, error, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        crypto.randomUUID(),
        input.sessionId ?? null,
        input.provider ?? null,
        input.model ?? null,
        input.ok ? 1 : 0,
        input.degraded ? 1 : 0,
        input.latencyMs,
        input.promptTokens ?? null,
        input.completionTokens ?? null,
        input.totalTokens ?? null,
        input.error ?? null,
        nowIso(),
      );
  }

  listAgentCalls(sinceIso: string, limit = 5000): Record<string, unknown>[] {
    return this.storage.sql
      .prepare(
        `SELECT created_at, provider, model, ok, degraded, latency_ms, total_tokens
         FROM agent_call_logs WHERE created_at > ? ORDER BY created_at DESC LIMIT ?`,
      )
      .all<Record<string, unknown>>(sinceIso, limit);
  }

  readProfile(): ProfileRecord {
    const sql = this.storage.sql;
    const read = (key: string) =>
      sql.prepare('SELECT value FROM meta WHERE key = ?').get<{ value: string }>(key)?.value ?? null;
    return {
      nickname: read('profile.nickname'),
      timezone: read('profile.timezone') ?? 'UTC',
    };
  }

  writeProfile(patch: { nickname?: string; timezone?: string }): ProfileRecord {
    return this.storage.transaction(() => {
      const sql = this.storage.sql;
      const at = nowIso();
      const upsert = sql.prepare(
        `INSERT INTO meta (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      );
      if (patch.nickname !== undefined) upsert.run('profile.nickname', patch.nickname, at);
      if (patch.timezone !== undefined) upsert.run('profile.timezone', patch.timezone, at);
      return this.readProfile();
    });
  }

  // ---- 行为结果流与行动合同（Task 7） ----

  exportDump(): UserDump {
    return dumpUserStore(this.storage);
  }

  importDump(dump: UserDump): { tables: number; rows: number } {
    return restoreUserStore(this.storage, dump);
  }

  behaviorSnapshot(): BehaviorSnapshot {
    return readBehaviorSnapshot(this.storage);
  }

  listBehaviorEvents(input: { after: number; limit?: number }): BehaviorEventPage {
    return readBehaviorEvents(this.storage, input);
  }

  handoff(input: HandoffInput): HandoffReceipt {
    return acceptHandoff(this.storage, input);
  }

  handoffReceipt(sourceProduct: string, sourceItemId: string): HandoffReceipt | null {
    return readHandoffReceipt(this.storage, sourceProduct, sourceItemId);
  }

  privacyDeleteHandoff(input: HandoffDeleteInput): HandoffReceipt {
    return deleteHandoffFromSource(this.storage, input);
  }

  deleteAllData(): { deleted_commitments: number; deleted_signals: number } {
    return this.storage.transaction(() => {
      const sql = this.storage.sql;
      const commitments = Number(sql.prepare('SELECT count(*) AS c FROM items').get<{ c: number }>()?.c ?? 0);
      const signals = Number(sql.prepare('SELECT count(*) AS c FROM signals').get<{ c: number }>()?.c ?? 0);
      for (const table of [
        'item_steps',
        'source_links',
        'nudge_options',
        'nudges',
        'windows',
        'decisions',
        'feedback',
        'signals',
        'context_snapshots',
        'agent_memories',
        'agent_action_logs',
        'agent_call_logs',
        'behavior_events',
        'behavior_aggregates',
        'behavior_cursors',
        'outbox',
        'guardrails',
        'rhythm',
        'items',
        // meta 也属于用户数据（profile.nickname / profile.timezone 都在这里）。
        // schema_version 是内部版本号，重建后立即写回，不保留任何用户键。
        'meta',
      ]) {
        sql.prepare(`DELETE FROM ${table}`).run();
      }
      sql
        .prepare('INSERT INTO meta (key, value, updated_at) VALUES (?, ?, ?)')
        .run('schema_version', String(SCHEMA_VERSION), nowIso());
      return { deleted_commitments: commitments, deleted_signals: signals };
    });
  }
}

function latestWindowReason(sql: SqlDb, itemId: string): string | null {
  return (
    sql
      .prepare('SELECT reason_text FROM windows WHERE item_id = ? ORDER BY created_at DESC LIMIT 1')
      .get<{ reason_text: string }>(itemId)?.reason_text ?? null
  );
}
