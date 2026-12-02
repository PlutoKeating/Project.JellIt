// 行为结果流（JellIt → GleanIt）与行动合同（SayIt → JellIt）的 DO 侧实现。
//
// 行为流是 append-only 的 behavior_events，按每用户 cursor 升序读取；读取本身不推进任何游标，
// 消费方本地持久化后用自己的 after 再拉一次。墓碑只暴露 ID/类型/时间，事件 payload 由领域事务
// 事先构造成不含正文的字段集合。
//
// 行动链以 (source_product, source_item_id) 为稳定来源 ID；SayIt 只提供修订与派生输入，
// JellIt 的 DO 是行动状态的唯一写者。幂等键就是 event_id；同一来源的重复托付不会建第二个事项。
import { BEHAVIOR_SCHEMA_VERSION } from './schema';
export { BEHAVIOR_SCHEMA_VERSION };import {
  BadRequestError,
  ConflictError,
  DomainError,
  NotFoundError,
  appendEvent,
  hashEventEnvelope,
  sha256Hex,
  timestamp,
  timestampOrNull,
  type BehaviorEventSpec,
  type BehaviorScope,
  type DbStorage,
  type EventEnvelopeInput,
  type SqlDb,
} from './tx';

export const ACTION_SCHEMA_VERSION = 'jellit.action.v1';
export const DEFAULT_EVENT_LIMIT = 100;
export const MAX_EVENT_LIMIT = 500;

export const BEHAVIOR_PAGE_FIELDS = [
  'schema_version',
  'after',
  'limit',
  'head_cursor',
  'oldest_cursor',
  'next_after',
  'has_more',
  'events',
] as const;

export const BEHAVIOR_EVENT_FIELDS = [
  'schema_version',
  'event_id',
  'cursor',
  'aggregate_type',
  'aggregate_id',
  'kind',
  'authority',
  'revision',
  'occurred_at',
  'recorded_at',
  'source',
  'scope',
  'payload',
  'tombstone',
] as const;

export const BEHAVIOR_TOMBSTONE_FIELDS = [
  'schema_version',
  'event_id',
  'cursor',
  'aggregate_type',
  'aggregate_id',
  'kind',
  'revision',
  'occurred_at',
  'recorded_at',
  'tombstone',
] as const;

export const BEHAVIOR_SNAPSHOT_FIELDS = [
  'schema_version',
  'generation',
  'head_cursor',
  'oldest_cursor',
  'generated_at',
  'items',
] as const;

export const BEHAVIOR_SNAPSHOT_ITEM_FIELDS = [
  'item_id',
  'status',
  'revision',
  'updated_at',
  'due_at',
  'muted',
  'source',
] as const;

export const BEHAVIOR_SOURCE_FIELDS = ['source_product', 'source_item_id', 'source_revision'] as const;

export const BEHAVIOR_DELETION_RECEIPT_FIELDS = [
  'deleted',
  'deleted_at',
  'kind',
  'version',
  'state',
] as const;

export const ACTION_HANDOFF_REQUEST_FIELDS = [
  'schema_version',
  'idempotency_key',
  'source_product',
  'source_item_id',
  'source_revision',
  'derived',
] as const;

export const ACTION_HANDOFF_DERIVED_FIELDS = ['title', 'due_at', 'category'] as const;

export const ACTION_CANCEL_REQUEST_FIELDS = [
  'schema_version',
  'idempotency_key',
  'source_product',
  'source_item_id',
  'source_revision',
] as const;

export const ACTION_RECEIPT_FIELDS = [
  'schema_version',
  'source_product',
  'source_item_id',
  'source_revision',
  'item_id',
  'state',
  'revision',
  'updated_at',
  'tombstone',
] as const;

export const ACTION_STATES = [
  'parked',
  'window_candidate',
  'nudged',
  'done',
  'abandoned',
  'rescued',
  'cancelled',
  'muted',
  'deleted',
] as const;

export const ACTION_TERMINAL_STATES = ['done', 'abandoned', 'cancelled', 'deleted'] as const;

/** 游标比服务端保留窗口更旧；调用方应先做 after=0 全量对账。 */
export class CursorGoneError extends DomainError {
  constructor() {
    super('cursor too old', 410);
  }
}

export interface BehaviorSourceDto {
  source_product: string;
  source_item_id: string;
  source_revision: number | null;
}

export interface BehaviorEventDto {
  schema_version: string;
  event_id: string;
  cursor: number;
  aggregate_type: string;
  aggregate_id: string;
  kind: string;
  authority?: string;
  revision: number;
  occurred_at: string;
  recorded_at: string;
  source?: BehaviorSourceDto | null;
  scope?: { fields: string[]; purpose: string } | null;
  payload?: Record<string, unknown> | null;
  tombstone: boolean;
}

export interface BehaviorEventPage {
  schema_version: string;
  after: number;
  limit: number;
  head_cursor: number;
  oldest_cursor: number;
  next_after: number;
  has_more: boolean;
  events: BehaviorEventDto[];
}

export interface BehaviorSnapshotItem {
  item_id: string;
  status: string;
  revision: number;
  updated_at: string;
  due_at: string | null;
  muted: boolean;
  source: BehaviorSourceDto | null;
}

export interface BehaviorSnapshot {
  schema_version: string;
  generation: number;
  head_cursor: number;
  oldest_cursor: number;
  generated_at: string;
  items: BehaviorSnapshotItem[];
}

export interface HandoffDerivedInput {
  title: string;
  dueAt?: string | null;
  category?: string | null;
}

export interface HandoffInput {
  idempotencyKey: string;
  sourceProduct: string;
  sourceItemId: string;
  sourceRevision: number;
  derived: HandoffDerivedInput;
  occurredAt?: string | Date;
}

export interface HandoffDeleteInput {
  idempotencyKey: string;
  sourceProduct: string;
  sourceItemId: string;
  sourceRevision?: number;
  occurredAt?: string | Date;
}

export interface HandoffReceipt {
  schema_version: string;
  source_product: string;
  source_item_id: string;
  source_revision: number;
  item_id: string;
  state: string;
  revision: number;
  updated_at: string;
  tombstone: boolean;
}

interface CursorState {
  head: number;
  oldest: number;
}

interface EventRow {
  cursor: number;
  event_id: string;
  aggregate_type: string;
  aggregate_id: string;
  kind: string;
  authority: string;
  revision: number;
  occurred_at: string;
  recorded_at: string;
  source: string | null;
  scope: string | null;
  payload: string | null;
  tombstone: number;
  schema_version: string;
}

interface ItemRow {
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
  behavior_source: string | null;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
  muted_at: string | null;
}

interface HandoffBinding {
  schema_version: string;
  source_product: string;
  source_item_id: string;
  item_id: string;
  source_revision: number;
  derived: { title: string; due_at: string | null; category: string };
  edited_fields: string[];
  created_at: string;
  updated_at: string;
}

/** 隐私删除后只留稳定来源 ID 与时间；没有标题、正文、派生值或用户编辑。 */
export interface HandoffTombstone {
  schema_version: string;
  source_product: string;
  source_item_id: string;
  item_id: string;
  source_revision: number;
  created_at: string;
  updated_at: string;
  deleted: true;
}

type HandoffRecord = HandoffBinding | HandoffTombstone;

const HANDOFF_SCOPE: BehaviorScope = {
  fields: ['item_id', 'status', 'due_at', 'source_id'],
  purpose: 'behavior_evidence',
};

const HANDOFF_SOURCE_PREFIX = 'handoff.source:';
const HANDOFF_ITEM_PREFIX = 'handoff.item:';
const HANDOFF_TERMINAL = new Set(['done', 'abandoned', 'cancelled']);
const EDITABLE_DERIVED = new Set(['title', 'due_at', 'category']);

const nowIso = () => new Date().toISOString();

function requireString(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new BadRequestError(`${name} must be a non-empty string`);
  return value.trim();
}

function requireRevision(value: unknown): number {
  const revision = Number(value);
  if (!Number.isInteger(revision) || revision < 1) throw new BadRequestError('source_revision must be a positive integer');
  return revision;
}

function parseJson<T>(raw: string | null): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function cursorState(sql: SqlDb): CursorState {
  const row = sql
    .prepare('SELECT head_cursor, oldest_cursor FROM behavior_cursors WHERE id = 1')
    .get<{ head_cursor: number; oldest_cursor: number }>();
  if (!row) return { head: 0, oldest: 1 };
  return { head: Number(row.head_cursor), oldest: Number(row.oldest_cursor) };
}

function sourceDto(raw: string | null): BehaviorSourceDto | null {
  const source = parseJson<Record<string, unknown>>(raw);
  if (!source || typeof source.type !== 'string' || typeof source.objectId !== 'string') return null;
  return {
    source_product: source.type,
    source_item_id: source.objectId,
    source_revision: Number.isInteger(source.revision) ? Number(source.revision) : null,
  };
}

function itemSourceDto(raw: string | null): BehaviorSourceDto | null {
  return sourceDto(raw);
}

function scopeDto(raw: string | null): { fields: string[]; purpose: string } | null {
  const scope = parseJson<Record<string, unknown>>(raw);
  if (!scope) return null;
  return {
    fields: Array.isArray(scope.fields) ? scope.fields.map(String) : [],
    purpose: typeof scope.purpose === 'string' ? scope.purpose : 'behavior_evidence',
  };
}

function payloadDto(raw: string | null): Record<string, unknown> | null {
  return parseJson<Record<string, unknown>>(raw);
}

function toEventDto(row: EventRow): BehaviorEventDto {
  const base = {
    schema_version: row.schema_version,
    event_id: row.event_id,
    cursor: Number(row.cursor),
    aggregate_type: row.aggregate_type,
    aggregate_id: row.aggregate_id,
    kind: row.kind,
    revision: Number(row.revision),
    occurred_at: row.occurred_at,
    recorded_at: row.recorded_at,
  };
  // 墓碑只允许 ID/类型/时间；来源、scope、payload 与 authority 都不返回。
  if (row.tombstone) return { ...base, tombstone: true };
  return {
    ...base,
    authority: row.authority,
    source: sourceDto(row.source),
    scope: scopeDto(row.scope),
    payload: payloadDto(row.payload),
    tombstone: false,
  };
}

export function readBehaviorEvents(
  storage: DbStorage,
  input: { after: number; limit?: number },
): BehaviorEventPage {
  const after = Number(input.after);
  if (!Number.isInteger(after) || after < 0) throw new BadRequestError('after must be a non-negative integer');
  const limit = input.limit === undefined ? DEFAULT_EVENT_LIMIT : Number(input.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_EVENT_LIMIT) {
    throw new BadRequestError(`limit must be an integer between 1 and ${MAX_EVENT_LIMIT}`);
  }

  const sql = storage.sql;
  const { head, oldest } = cursorState(sql);
  if (after > head) throw new ConflictError('cursor ahead of stream');
  if (after < oldest - 1) throw new CursorGoneError();

  const rows = sql
    .prepare(
      `SELECT cursor, event_id, aggregate_type, aggregate_id, kind, authority, revision,
              occurred_at, recorded_at, source, scope, payload, tombstone, schema_version
       FROM behavior_events WHERE cursor > ? ORDER BY cursor ASC LIMIT ?`,
    )
    .all<EventRow>(after, limit);
  const nextAfter = rows.length ? Number(rows[rows.length - 1].cursor) : after;

  return {
    schema_version: BEHAVIOR_SCHEMA_VERSION,
    after,
    limit,
    head_cursor: head,
    oldest_cursor: oldest,
    next_after: nextAfter,
    has_more: nextAfter < head,
    events: rows.map(toEventDto),
  };
}

export function readBehaviorSnapshot(storage: DbStorage): BehaviorSnapshot {
  const sql = storage.sql;
  const { head, oldest } = cursorState(sql);
  const rows = sql
    .prepare(
      `SELECT i.id, i.status, i.due_at, i.updated_at, i.muted_at, i.behavior_source,
              COALESCE(a.revision, 0) AS revision
       FROM items i
       LEFT JOIN behavior_aggregates a ON a.aggregate_type = 'item' AND a.aggregate_id = i.id
       ORDER BY i.updated_at ASC, i.id ASC`,
    )
    .all<{
      id: string;
      status: string;
      due_at: string | null;
      updated_at: string;
      muted_at: string | null;
      behavior_source: string | null;
      revision: number;
    }>();

  return {
    schema_version: BEHAVIOR_SCHEMA_VERSION,
    generation: head,
    head_cursor: head,
    oldest_cursor: oldest,
    generated_at: nowIso(),
    items: rows.map((row) => ({
      item_id: row.id,
      status: row.status,
      revision: Number(row.revision),
      updated_at: row.updated_at,
      due_at: row.due_at,
      muted: row.muted_at !== null,
      source: itemSourceDto(row.behavior_source),
    })),
  };
}

function readMeta(sql: SqlDb, key: string): string | null {
  return sql.prepare('SELECT value FROM meta WHERE key = ?').get<{ value: string }>(key)?.value ?? null;
}

function writeMeta(sql: SqlDb, key: string, value: string, at: string): void {
  sql
    .prepare(
      `INSERT INTO meta (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )
    .run(key, value, at);
}

function sourceKey(product: string, sourceItemId: string): string {
  return `${HANDOFF_SOURCE_PREFIX}${sha256Hex(`${product}\u0000${sourceItemId}`)}`;
}

function itemKey(itemId: string): string {
  return `${HANDOFF_ITEM_PREFIX}${itemId}`;
}

function itemIdFor(product: string, sourceItemId: string): string {
  return `hd_${sha256Hex(`${product}\u0000${sourceItemId}`).slice(0, 32)}`;
}

function isHandoffTombstone(record: HandoffRecord): record is HandoffTombstone {
  return (record as { deleted?: unknown }).deleted === true;
}

function readBindingBySource(sql: SqlDb, product: string, sourceItemId: string): HandoffRecord | null {
  return parseJson<HandoffRecord>(readMeta(sql, sourceKey(product, sourceItemId)));
}

function readBindingByItem(sql: SqlDb, itemId: string): HandoffBinding | null {
  const key = readMeta(sql, itemKey(itemId));
  if (!key) return null;
  const record = parseJson<HandoffRecord>(readMeta(sql, key));
  return record && !isHandoffTombstone(record) ? record : null;
}

function writeBinding(sql: SqlDb, binding: HandoffBinding, at: string): void {
  binding.updated_at = at;
  const key = sourceKey(binding.source_product, binding.source_item_id);
  writeMeta(sql, key, JSON.stringify(binding), at);
  writeMeta(sql, itemKey(binding.item_id), key, at);
}

export function nudgeOrigin(sql: SqlDb, item: Pick<ItemRow, 'id' | 'source_type' | 'behavior_source'>) {
  const binding = readBindingByItem(sql, item.id);
  if (binding?.source_product === 'sayit' && binding.item_id === item.id && Number.isSafeInteger(binding.source_revision) && binding.source_revision > 0) {
    return { kind: 'sayit' as const, id: binding.source_item_id, revision: binding.source_revision };
  }
  if (binding || item.source_type === 'handoff' || item.source_type === 'sayit' || item.id.startsWith('hd_') ||
      parseJson<{type?: string} | null>(item.behavior_source)?.type === 'sayit') return { kind: 'blocked' as const };
  return { kind: 'native' as const };
}

function getItemRow(sql: SqlDb, itemId: string): ItemRow | undefined {
  return sql.prepare('SELECT * FROM items WHERE id = ?').get<ItemRow>(itemId);
}

function aggregateRevision(sql: SqlDb, itemId: string): { revision: number; updated_at: string | null } {
  const row = sql
    .prepare(
      `SELECT revision, updated_at FROM behavior_aggregates
       WHERE aggregate_type = 'item' AND aggregate_id = ?`,
    )
    .get<{ revision: number; updated_at: string }>(itemId);
  return { revision: Number(row?.revision ?? 0), updated_at: row?.updated_at ?? null };
}

function stateOf(item: ItemRow | undefined): { state: string; tombstone: boolean } {
  if (!item) return { state: 'deleted', tombstone: true };
  if (item.status === 'done' || item.status === 'abandoned' || item.status === 'cancelled') {
    return { state: item.status, tombstone: false };
  }
  if (item.muted_at !== null) return { state: 'muted', tombstone: false };
  return { state: item.status, tombstone: false };
}

function receiptFor(sql: SqlDb, record: HandoffRecord): HandoffReceipt {
  if (isHandoffTombstone(record)) {
    const aggregate = aggregateRevision(sql, record.item_id);
    return {
      schema_version: ACTION_SCHEMA_VERSION,
      source_product: record.source_product,
      source_item_id: record.source_item_id,
      source_revision: record.source_revision,
      item_id: record.item_id,
      state: 'deleted',
      revision: aggregate.revision,
      updated_at: aggregate.updated_at ?? record.updated_at,
      tombstone: true,
    };
  }
  const item = getItemRow(sql, record.item_id);
  const state = stateOf(item);
  const aggregate = aggregateRevision(sql, record.item_id);
  return {
    schema_version: ACTION_SCHEMA_VERSION,
    source_product: record.source_product,
    source_item_id: record.source_item_id,
    source_revision: record.source_revision,
    item_id: record.item_id,
    state: state.state,
    revision: aggregate.revision,
    updated_at: item?.updated_at ?? aggregate.updated_at ?? record.updated_at,
    tombstone: state.tombstone,
  };
}

function handoffEnvelope(input: HandoffInput, kind: string, itemId: string): EventEnvelopeInput {
  const derived = resolvedDerived(input, { title: '', dueAt: null, category: 'life' });
  return {
    aggregateType: 'item',
    aggregateId: itemId,
    kind,
    authority: 'system_fact',
    source: {
      type: input.sourceProduct,
      objectId: input.sourceItemId,
      revision: input.sourceRevision,
    },
    scope: HANDOFF_SCOPE,
    payload: {
      source_product: input.sourceProduct,
      source_item_id: input.sourceItemId,
      source_revision: input.sourceRevision,
    },
    content: {
      source_product: input.sourceProduct,
      source_item_id: input.sourceItemId,
      source_revision: input.sourceRevision,
      derived: {
        title: derived.title,
        due_at: derived.dueAt,
        category: derived.category,
      },
    },
  };
}

interface ResolvedDerived {
  title: string;
  dueAt: string | null;
  category: string;
}

function resolvedDerived(
  input: HandoffInput,
  fallback: { title: string; dueAt: string | null; category: string },
): ResolvedDerived {
  const title = requireString(input.derived.title, 'derived.title');
  const dueAt =
    input.derived.dueAt === undefined
      ? fallback.dueAt
      : input.derived.dueAt === null
        ? null
        : (timestampOrNull(input.derived.dueAt) ?? null);
  const category = input.derived.category ? requireString(input.derived.category, 'derived.category') : fallback.category;
  return { title, dueAt, category };
}

interface ExistingHandoffEvent {
  kind: string;
  content_hash: string;
  result_json: string | null;
}

function existingHandoffEvent(sql: SqlDb, eventId: string): ExistingHandoffEvent | undefined {
  return sql
    .prepare('SELECT kind, content_hash, result_json FROM behavior_events WHERE event_id = ?')
    .get<ExistingHandoffEvent>(eventId);
}

function replayHandoff(
  sql: SqlDb,
  input: HandoffInput,
  itemId: string,
  existing: ExistingHandoffEvent,
): HandoffReceipt {
  if (existing.kind !== 'item.handoff_accepted' && existing.kind !== 'item.source_revision_applied') {
    throw new ConflictError('idempotency key already used by another event kind');
  }
  const envelope = handoffEnvelope(input, existing.kind, itemId);
  if (hashEventEnvelope(envelope) !== existing.content_hash) {
    throw new ConflictError('idempotency key already exists with different content');
  }
  const result = parseJson<{ item_id?: string }>(existing.result_json);
  const resolvedItemId = result?.item_id ?? itemId;
  const binding = readBindingBySource(sql, input.sourceProduct, input.sourceItemId);
  if (binding) return receiptFor(sql, binding);

  // 事件已提交但绑定元数据缺失（异常恢复）：用事件结果给出最小回执，不重建行动状态。
  const item = getItemRow(sql, resolvedItemId);
  const state = stateOf(item);
  const aggregate = aggregateRevision(sql, resolvedItemId);
  return {
    schema_version: ACTION_SCHEMA_VERSION,
    source_product: input.sourceProduct,
    source_item_id: input.sourceItemId,
    source_revision: input.sourceRevision,
    item_id: resolvedItemId,
    state: state.state,
    revision: aggregate.revision,
    updated_at: item?.updated_at ?? aggregate.updated_at ?? nowIso(),
    tombstone: state.tombstone,
  };
}

function upsertSourceLink(
  sql: SqlDb,
  itemId: string,
  product: string,
  sourceItemId: string,
  revision: number,
  at: string,
): void {
  sql
    .prepare(
      `INSERT INTO source_links (id, item_id, source_type, source_id, source_revision, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(source_type, source_id) DO UPDATE SET
         item_id = excluded.item_id,
         source_revision = excluded.source_revision,
         updated_at = excluded.updated_at`,
    )
    .run(crypto.randomUUID(), itemId, product, sourceItemId, revision, at, at);
}

function invalidateFuture(sql: SqlDb, itemId: string, at: string): void {
  sql
    .prepare("UPDATE windows SET status = 'superseded', expired_at = ? WHERE item_id = ? AND status IN ('candidate', 'served')")
    .run(at, itemId);
  sql.prepare("UPDATE nudges SET status = 'cancelled' WHERE item_id = ? AND status = 'scheduled'").run(itemId);
}

/**
 * 接受 SayIt 托付或应用来源新修订。返回稳定的回执投影：
 * state/revision/updated_at/tombstone + 稳定来源 ID，不返回标题或原始记录。
 */
export function handoff(storage: DbStorage, input: HandoffInput): HandoffReceipt {
  const idempotencyKey = requireString(input.idempotencyKey, 'idempotency_key');
  const product = requireString(input.sourceProduct, 'source_product');
  const sourceItemId = requireString(input.sourceItemId, 'source_item_id');
  const sourceRevision = requireRevision(input.sourceRevision);
  const itemId = itemIdFor(product, sourceItemId);
  const occurredAt = input.occurredAt === undefined ? undefined : timestamp(input.occurredAt);

  return storage.transaction(() => {
    const sql = storage.sql;
    const existing = existingHandoffEvent(sql, idempotencyKey);
    if (existing) return replayHandoff(sql, input, itemId, existing);

    const binding = readBindingBySource(sql, product, sourceItemId);
    const item = binding ? getItemRow(sql, binding.item_id) : undefined;

    if (binding) {
      if (isHandoffTombstone(binding)) return receiptFor(sql, binding);
      // 终态、muted 与已删除事项不因来源修订复活；内容缺失时只回墓碑。
      if (!item || HANDOFF_TERMINAL.has(item.status) || item.muted_at !== null) {
        return receiptFor(sql, binding);
      }

      if (sourceRevision < binding.source_revision) {
        throw new ConflictError(`source revision did not advance: ${sourceRevision} < ${binding.source_revision}`);
      }
      if (sourceRevision === binding.source_revision) return receiptFor(sql, binding);

      const fallback = {
        title: item.title,
        dueAt: item.due_at,
        category: binding.derived.category ?? item.category,
      };
      const derived = resolvedDerived(input, fallback);
      const edited = new Set(binding.edited_fields);
      const nextTitle = edited.has('title') ? item.title : derived.title;
      const nextDueAt = edited.has('due_at') ? item.due_at : derived.dueAt;
      const nextCategory = edited.has('category') ? item.category : derived.category;
      const at = nowIso();

      sql
        .prepare('UPDATE items SET title = ?, due_at = ?, category = ?, updated_at = ? WHERE id = ?')
        .run(nextTitle, nextDueAt, nextCategory, at, item.id);
      upsertSourceLink(sql, item.id, product, sourceItemId, sourceRevision, at);
      invalidateFuture(sql, item.id, at);

      binding.source_revision = sourceRevision;
      binding.derived = {
        title: nextTitle,
        due_at: nextDueAt,
        category: nextCategory,
      };
      writeBinding(sql, binding, at);

      const envelope = handoffEnvelope(input, 'item.source_revision_applied', item.id);
      const event: BehaviorEventSpec = {
        eventId: idempotencyKey,
        ...envelope,
        idempotency: envelope,
        occurredAt,
        payload: {
          ...(envelope.payload ?? {}),
          status: item.status,
          changed_fields: [
            ...(nextTitle !== item.title ? ['title'] : []),
            ...(nextDueAt !== item.due_at ? ['due_at'] : []),
            ...(nextCategory !== item.category ? ['category'] : []),
          ],
        },
        result: { item_id: item.id, status: item.status },
      };
      appendEvent(sql, event);
      return receiptFor(sql, binding);
    }

    // 首次托付：稳定来源 ID 对应稳定事项 ID；事项一律先 parked。
    const derived = resolvedDerived(input, { title: '', dueAt: null, category: 'life' });
    const at = nowIso();
    const behaviorSource = { type: product, objectId: sourceItemId, revision: sourceRevision };
    sql
      .prepare(
        `INSERT INTO items
          (id, title, raw_text, source_type, category, status, due_at, importance, urgency, abandon_cost,
           est_minutes, constraints_json, behavior_source, created_at, updated_at, closed_at, muted_at)
         VALUES (?, ?, ?, 'handoff', ?, 'parked', ?, 2, 2, 2, 5, NULL, ?, ?, ?, NULL, NULL)`,
      )
      .run(
        itemId,
        derived.title,
        derived.title,
        derived.category,
        derived.dueAt,
        JSON.stringify(behaviorSource),
        at,
        at,
      );
    upsertSourceLink(sql, itemId, product, sourceItemId, sourceRevision, at);
    const newBinding: HandoffBinding = {
      schema_version: ACTION_SCHEMA_VERSION,
      source_product: product,
      source_item_id: sourceItemId,
      item_id: itemId,
      source_revision: sourceRevision,
      derived: { title: derived.title, due_at: derived.dueAt, category: derived.category },
      edited_fields: [],
      created_at: at,
      updated_at: at,
    };
    writeBinding(sql, newBinding, at);

    const envelope = handoffEnvelope(input, 'item.handoff_accepted', itemId);
    const event: BehaviorEventSpec = {
      eventId: idempotencyKey,
      ...envelope,
      idempotency: envelope,
      occurredAt,
      payload: {
        ...(envelope.payload ?? {}),
        status: 'parked',
        category: derived.category,
        due_at: derived.dueAt,
      },
      result: { item_id: itemId, status: 'parked' },
    };
    appendEvent(sql, event);
    return receiptFor(sql, newBinding);
  });
}

function privacyDeleteEnvelope(input: HandoffDeleteInput, itemId: string): EventEnvelopeInput {
  return {
    aggregateType: 'item',
    aggregateId: itemId,
    kind: 'item.source_deleted',
    authority: 'system_fact',
    source: {
      type: input.sourceProduct,
      objectId: input.sourceItemId,
      // 隐私删除是墓碑：不参与来源修订单调检查，等同/更旧修订也必须能删除。
      revision: undefined,
    },
    scope: HANDOFF_SCOPE,
    tombstone: true,
    content: {
      source_product: input.sourceProduct,
      source_item_id: input.sourceItemId,
      source_revision: input.sourceRevision ?? null,
    },
  };
}

function syntheticTombstone(
  input: HandoffDeleteInput,
  itemId: string,
  revision: number,
  at: string,
): HandoffTombstone {
  return {
    schema_version: ACTION_SCHEMA_VERSION,
    source_product: input.sourceProduct,
    source_item_id: input.sourceItemId,
    item_id: itemId,
    source_revision: revision,
    created_at: at,
    updated_at: at,
    deleted: true,
  };
}

/**
 * 来源隐私删除：清除派生事项正文（整行 items，级联窗口/提醒/来源链接）与 live binding，
 * 但保留只含稳定来源 ID/时间的墓碑，供回执与 GleanIt 擦除继续按同一来源核对。
 * 账号级清理仍由 Task 8 的删除消费者执行；这里只处理来源驱动的隐私删除。
 */
export function privacyDeleteHandoff(storage: DbStorage, input: HandoffDeleteInput): HandoffReceipt {
  const idempotencyKey = requireString(input.idempotencyKey, 'idempotency_key');
  const product = requireString(input.sourceProduct, 'source_product');
  const sourceItemId = requireString(input.sourceItemId, 'source_item_id');
  const sourceRevision = input.sourceRevision === undefined ? undefined : requireRevision(input.sourceRevision);
  const itemId = itemIdFor(product, sourceItemId);
  const occurredAt = input.occurredAt === undefined ? undefined : timestamp(input.occurredAt);

  return storage.transaction(() => {
    const sql = storage.sql;
    const existing = existingHandoffEvent(sql, idempotencyKey);
    if (existing) {
      if (existing.kind !== 'item.source_deleted') {
        throw new ConflictError('idempotency key already used by another event kind');
      }
      const envelope = privacyDeleteEnvelope({ ...input, sourceRevision }, itemId);
      if (hashEventEnvelope(envelope) !== existing.content_hash) {
        throw new ConflictError('idempotency key already exists with different content');
      }
      const record = readBindingBySource(sql, product, sourceItemId);
      if (record) return receiptFor(sql, record);
      return receiptFor(sql, syntheticTombstone(input, itemId, sourceRevision ?? 0, nowIso()));
    }

    const record = readBindingBySource(sql, product, sourceItemId);
    if (!record) throw new NotFoundError('handoff not found');
    if (isHandoffTombstone(record)) return receiptFor(sql, record);

    const at = nowIso();
    const envelope = privacyDeleteEnvelope({ ...input, sourceRevision }, record.item_id);
    const event: BehaviorEventSpec = {
      eventId: idempotencyKey,
      ...envelope,
      idempotency: envelope,
      occurredAt,
      tombstone: true,
      result: { item_id: record.item_id, status: 'deleted' },
    };
    appendEvent(sql, event);

    // 正文、决定/反馈自由文本与来源绑定一并销毁；墓碑只保留稳定来源 ID、修订与时间。
    purgeItemFreeText(sql, record.item_id);
    sql.prepare('DELETE FROM items WHERE id = ?').run(record.item_id);
    sql.prepare('DELETE FROM source_links WHERE item_id = ?').run(record.item_id);
    sql.prepare('DELETE FROM meta WHERE key = ?').run(itemKey(record.item_id));
    const tombstone: HandoffTombstone = {
      schema_version: ACTION_SCHEMA_VERSION,
      source_product: record.source_product,
      source_item_id: record.source_item_id,
      item_id: record.item_id,
      source_revision: record.source_revision,
      created_at: record.created_at,
      updated_at: at,
      deleted: true,
    };
    writeMeta(sql, sourceKey(record.source_product, record.source_item_id), JSON.stringify(tombstone), at);
    return receiptFor(sql, tombstone);
  });
}

/** 删除事项时一并销毁挂在它下面的自由文本：决定理由与反馈评论（以及 effect_metrics JSON）。 */
export function purgeItemFreeText(sql: SqlDb, itemId: string): void {
  sql
    .prepare('DELETE FROM feedback WHERE decision_id IN (SELECT id FROM decisions WHERE item_id = ?)')
    .run(itemId);
  sql.prepare('DELETE FROM decisions WHERE item_id = ?').run(itemId);
}

const ITEM_DELETED_PREFIX = 'item_deleted:';

export interface ItemDeletedTombstone {
  item_id: string;
  deleted_at: string;
}

/** 硬删除事项的内容无关墓碑；只记 ID 与时间，不记标题/正文/理由/评论。 */
export function recordItemDeletedTombstone(sql: SqlDb, itemId: string, at = nowIso()): void {
  writeMeta(sql, `${ITEM_DELETED_PREFIX}${itemId}`, JSON.stringify({ deleted_at: at }), at);
}

export function listItemDeletedTombstones(sql: SqlDb): ItemDeletedTombstone[] {
  const rows = sql
    .prepare("SELECT key, value FROM meta WHERE key LIKE 'item_deleted:%'")
    .all<{ key: string; value: string }>();
  return rows
    .map((row) => {
      const value = parseJson<{ deleted_at?: unknown }>(row.value);
      if (typeof value?.deleted_at !== 'string') return null;
      return { item_id: row.key.slice(ITEM_DELETED_PREFIX.length), deleted_at: value.deleted_at };
    })
    .filter((row): row is ItemDeletedTombstone => row !== null);
}

/** 导入旧 dump 后重新压回本地硬删除事实：删 item、清自由文本、保留墓碑 key。 */
export function enforceItemDeletedTombstones(sql: SqlDb, tombstones: ItemDeletedTombstone[]): void {
  for (const tombstone of tombstones) {
    purgeItemFreeText(sql, tombstone.item_id);
    sql.prepare('DELETE FROM items WHERE id = ?').run(tombstone.item_id);
    sql.prepare('DELETE FROM source_links WHERE item_id = ?').run(tombstone.item_id);
    writeMeta(sql, `${ITEM_DELETED_PREFIX}${tombstone.item_id}`, JSON.stringify({ deleted_at: tombstone.deleted_at }), tombstone.deleted_at);
  }
}

/** 读取当前 DO 中所有 handoff 墓碑；备份恢复时用来阻止旧快照复活已删除正文。 */
export function listHandoffTombstones(sql: SqlDb): HandoffTombstone[] {
  const rows = sql
    .prepare("SELECT value FROM meta WHERE key LIKE 'handoff.source:%'")
    .all<{ value: string }>();
  return rows
    .map((row) => parseJson<HandoffRecord>(row.value))
    .filter((record): record is HandoffTombstone => record !== null && isHandoffTombstone(record));
}

/** 把当前墓碑重新压回导入后的 DO：删掉同一 item 的正文/来源链接，只保留墓碑键。 */
export function enforceHandoffTombstones(sql: SqlDb, tombstones: HandoffTombstone[]): void {
  for (const tombstone of tombstones) {
    purgeItemFreeText(sql, tombstone.item_id);
    sql.prepare('DELETE FROM items WHERE id = ?').run(tombstone.item_id);
    sql.prepare('DELETE FROM source_links WHERE item_id = ?').run(tombstone.item_id);
    sql.prepare('DELETE FROM meta WHERE key = ?').run(itemKey(tombstone.item_id));
    writeMeta(sql, sourceKey(tombstone.source_product, tombstone.source_item_id), JSON.stringify(tombstone), tombstone.updated_at);
  }
}

/**
 * 隐私删除后恢复检查：来源绑定已变成墓碑时，不允许把事项从快照复活。
 * 普通删除（绑定仍是 live binding）不受影响，agent undo 仍可恢复。
 */
export function handoffRestoreBlocked(sql: SqlDb, behaviorSourceRaw: string | null): boolean {
  const source = parseJson<{ type?: unknown; objectId?: unknown }>(behaviorSourceRaw);
  if (typeof source?.type !== 'string' || typeof source.objectId !== 'string') return false;
  const record = readBindingBySource(sql, source.type, source.objectId);
  return record !== null && isHandoffTombstone(record);
}

/** 用户在 JellIt 明确改过 title/due_at 时记录字段所有权，来源修订不再覆盖这些字段。 */
export function markHandoffUserEdited(sql: SqlDb, itemId: string, keys: string[]): void {
  const relevant = keys.filter((key) => EDITABLE_DERIVED.has(key));
  if (!relevant.length) return;
  const binding = readBindingByItem(sql, itemId);
  if (!binding) return;
  const edited = new Set(binding.edited_fields);
  for (const key of relevant) edited.add(key);
  binding.edited_fields = [...edited].sort();
  writeBinding(sql, binding, nowIso());
}

export function readHandoffReceipt(
  storage: DbStorage,
  product: string,
  sourceItemId: string,
): HandoffReceipt | null {
  const binding = readBindingBySource(storage.sql, product, sourceItemId);
  return binding ? receiptFor(storage.sql, binding) : null;
}
