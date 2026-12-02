// Durable Object SQLite 的事务与行为事件写入。
// 事务由 DbStorage 提供：生产是 ctx.storage.transactionSync，单测是 node:sqlite 的 BEGIN/COMMIT。
// 每个领域事务先在事务内查 event_id，确认没有重放后才写领域状态；事件、每聚合修订、
// 每用户游标与 outbox 在同一事务提交或回滚。
import { createHash } from 'node:crypto';
import { BEHAVIOR_SCHEMA_VERSION } from './schema';

export type SqlValue = string | number | bigint | null | ArrayBuffer | Uint8Array;

export interface SqlStatement {
  run(...params: SqlValue[]): { changes: number };
  get<T = Record<string, unknown>>(...params: SqlValue[]): T | undefined;
  all<T = Record<string, unknown>>(...params: SqlValue[]): T[];
}

export interface SqlDb {
  exec(sql: string): void;
  prepare(sql: string): SqlStatement;
}

export interface DbStorage {
  sql: SqlDb;
  transaction<T>(fn: () => T): T;
}

export class DomainError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = this.constructor.name;
  }
}

export class BadRequestError extends DomainError {
  constructor(message: string) {
    super(message, 400);
  }
}

export class NotFoundError extends DomainError {
  constructor(message: string) {
    super(message, 404);
  }
}

export class ConflictError extends DomainError {
  constructor(message: string) {
    super(message, 409);
  }
}

export type BehaviorAuthority =
  | 'user_behavior'
  | 'delivery_receipt'
  | 'reality_receipt'
  | 'model_interpretation'
  | 'draft'
  | 'system_fact';

export type BehaviorAggregateType = 'item' | 'window' | 'nudge' | 'decision' | 'feedback';

const AUTHORITIES = new Set<BehaviorAuthority>([
  'user_behavior',
  'delivery_receipt',
  'reality_receipt',
  'model_interpretation',
  'draft',
  'system_fact',
]);

const AGGREGATE_TYPES = new Set<BehaviorAggregateType>(['item', 'window', 'nudge', 'decision', 'feedback']);

export interface BehaviorSource {
  /** SourceIdentity.type：事件来自哪个产品/来源，例如 calendar。 */
  type?: string;
  accountId?: string;
  objectId?: string;
  revision?: number;
  upstream?: unknown;
}

export interface BehaviorScope {
  fields: string[];
  purpose: 'behavior_evidence';
}

export interface EventEnvelopeInput {
  aggregateType: BehaviorAggregateType;
  aggregateId: string;
  kind: string;
  authority: BehaviorAuthority;
  source?: BehaviorSource;
  scope?: BehaviorScope;
  payload?: Record<string, unknown> | null;
  tombstone?: boolean;
  /** 只参与幂等摘要、不落行为事件的领域输入（正文、提醒标题、选项等）。 */
  content?: unknown;
}

export interface BehaviorEventSpec extends EventEnvelopeInput {
  eventId?: string;
  occurredAt?: string | Date | number;
  /** 只存消费方可见的 ID/状态/修订摘要，绝不存事项正文。 */
  result?: Record<string, unknown> | null;
  /**
   * 只用调用方输入构造的幂等信封；存在时摘要只看它。
   * 用于避免为了拿 domain 字段而在 replay 之前查 nudge/source_links。
   */
  idempotency?: EventEnvelopeInput;
}

export interface EventEnvelope {
  schemaVersion: string;
  aggregateType: BehaviorAggregateType;
  aggregateId: string;
  kind: string;
  authority: BehaviorAuthority;
  source: BehaviorSource | null;
  scope: BehaviorScope | null;
  payload: Record<string, unknown> | null;
  tombstone: boolean;
  content: unknown;
}

export interface BehaviorEventResult {
  eventId: string;
  cursor: number;
  revision: number;
}

export type EventResult = BehaviorEventResult;

export interface StoredEvent {
  cursor: number;
  revision: number;
  content_hash: string;
  result_json: string | null;
}

/** 稳定 JSON：键排序、忽略 undefined，只用于幂等比较。 */
export function canonical(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((key) => obj[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(obj[key])}`).join(',')}}`;
}

/** 事务内同步 SHA-256；node:crypto 在有 nodejs_compat 的 Worker 里可用。 */
export function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export function hashContent(value: unknown): string {
  return sha256Hex(canonical(value));
}

/**
 * 事件幂等信封：覆盖聚合类型/生效聚合 ID、kind、authority、source、scope、payload、
 * tombstone 与 schema 版本。occurredAt 与本地分配的 cursor/revision 不进摘要。
 * 聚合 ID 必须在调用前生成好；同一 event_id 换一个聚合 ID 必须冲突，不能重放。
 */
export function eventEnvelope(input: EventEnvelopeInput): EventEnvelope {
  const tombstone = input.tombstone === true;
  return {
    schemaVersion: BEHAVIOR_SCHEMA_VERSION,
    aggregateType: input.aggregateType,
    aggregateId: input.aggregateId,
    kind: input.kind,
    authority: input.authority,
    source: input.source ?? null,
    scope: input.scope ?? null,
    payload: tombstone ? null : (input.payload ?? null),
    tombstone,
    content: input.content ?? null,
  };
}

export function hashEventEnvelope(input: EventEnvelopeInput): string {
  return hashContent(eventEnvelope(input));
}

export function timestamp(value: string | Date | number): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) throw new BadRequestError('invalid timestamp');
  return date.toISOString();
}

export function timestampOrNull(value: string | Date | number | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return timestamp(value);
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new BadRequestError(`${name} must be a non-empty string`);
  return value;
}

export function findEvent(sql: SqlDb, eventId: string): StoredEvent | undefined {
  return sql
    .prepare('SELECT cursor, revision, content_hash, result_json FROM behavior_events WHERE event_id = ?')
    .get<StoredEvent>(eventId);
}

export function replayEvent<T extends Record<string, unknown>>(
  sql: SqlDb,
  eventId: string | undefined,
  spec: BehaviorEventSpec,
): (T & BehaviorEventResult) | null {
  if (!eventId) return null;
  const row = findEvent(sql, eventId);
  if (!row) return null;
  const contentHash = hashEventEnvelope(spec.idempotency ?? spec);
  if (row.content_hash !== contentHash) {
    throw new ConflictError(`event_id already exists with different content: ${eventId}`);
  }
  const data = row.result_json ? (JSON.parse(row.result_json) as T) : ({} as T);
  return { ...data, eventId, cursor: Number(row.cursor), revision: Number(row.revision) };
}

/** 在当前事务内追加事件、推进聚合修订与游标、写一条只有 ID 的 outbox。 */
export function appendEvent(sql: SqlDb, spec: BehaviorEventSpec): BehaviorEventResult {
  if (!AGGREGATE_TYPES.has(spec.aggregateType)) throw new BadRequestError(`unsupported aggregate: ${spec.aggregateType}`);
  if (!AUTHORITIES.has(spec.authority)) throw new BadRequestError(`unsupported authority: ${spec.authority}`);
  const aggregateId = requiredString(spec.aggregateId, 'aggregateId');
  const kind = requiredString(spec.kind, 'kind');

  const tombstone = spec.tombstone === true;
  if (tombstone && spec.payload && Object.keys(spec.payload).length) {
    throw new BadRequestError('tombstones cannot carry content');
  }
  const payload = tombstone ? null : (spec.payload ?? null);
  const contentHash = hashEventEnvelope(spec.idempotency ?? spec);
  const eventId = spec.eventId ?? crypto.randomUUID();
  const occurredAt = spec.occurredAt === undefined ? new Date().toISOString() : timestamp(spec.occurredAt);
  const recordedAt = new Date().toISOString();
  const sourceRevision = Number.isInteger(spec.source?.revision) ? Number(spec.source!.revision) : null;

  const aggregate = sql
    .prepare(
      'SELECT revision, source_revision FROM behavior_aggregates WHERE aggregate_type = ? AND aggregate_id = ?',
    )
    .get<{ revision: number; source_revision: number | null }>(spec.aggregateType, aggregateId);

  if (sourceRevision !== null && aggregate?.source_revision != null && sourceRevision <= Number(aggregate.source_revision)) {
    throw new ConflictError(`source revision did not advance: ${sourceRevision} <= ${aggregate.source_revision}`);
  }

  const revision = Number(aggregate?.revision ?? 0) + 1;
  const cursorRow = sql.prepare('SELECT head_cursor FROM behavior_cursors WHERE id = 1').get<{ head_cursor: number }>();
  const cursor = Number(cursorRow?.head_cursor ?? 0) + 1;

  if (cursorRow) {
    sql.prepare('UPDATE behavior_cursors SET head_cursor = ?, updated_at = ? WHERE id = 1').run(cursor, recordedAt);
  } else {
    sql
      .prepare('INSERT INTO behavior_cursors (id, head_cursor, oldest_cursor, updated_at) VALUES (1, ?, 1, ?)')
      .run(cursor, recordedAt);
  }

  sql
    .prepare(
      `INSERT INTO behavior_events
        (cursor, event_id, aggregate_type, aggregate_id, kind, authority, revision, occurred_at, recorded_at,
         source, scope, payload, tombstone, schema_version, content_hash, result_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      cursor,
      eventId,
      spec.aggregateType,
      aggregateId,
      kind,
      spec.authority,
      revision,
      occurredAt,
      recordedAt,
      spec.source ? JSON.stringify(spec.source) : null,
      spec.scope ? JSON.stringify(spec.scope) : null,
      payload ? JSON.stringify(payload) : null,
      tombstone ? 1 : 0,
      BEHAVIOR_SCHEMA_VERSION,
      contentHash,
      spec.result === undefined ? null : JSON.stringify({ ...spec.result, revision }),
    );

  sql
    .prepare(
      `INSERT INTO behavior_aggregates
        (aggregate_type, aggregate_id, revision, source_revision, last_cursor, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(aggregate_type, aggregate_id) DO UPDATE SET
         revision = excluded.revision,
         source_revision = COALESCE(excluded.source_revision, behavior_aggregates.source_revision),
         last_cursor = excluded.last_cursor,
         updated_at = excluded.updated_at`,
    )
    .run(spec.aggregateType, aggregateId, revision, sourceRevision, cursor, recordedAt);

  sql
    .prepare(
      `INSERT OR IGNORE INTO outbox (id, event_id, topic, payload, created_at)
       VALUES (?, ?, 'behavior.event', ?, ?)`,
    )
    .run(eventId, eventId, JSON.stringify({ event_id: eventId, cursor }), recordedAt);

  return { eventId, cursor, revision };
}

/** 生产环境：Durable Object 的 SQLite + transactionSync。 */
export function durableStorage(storage: DurableObjectStorage): DbStorage {
  const sql: SqlDb = {
    exec: (query) => {
      storage.sql.exec(query);
    },
    prepare: (query) => ({
      run: (...params) => {
        const cursor = storage.sql.exec(query, ...params);
        return { changes: cursor.rowsWritten };
      },
      get: <T = Record<string, unknown>>(...params: SqlValue[]): T | undefined => {
        const rows = storage.sql.exec(query, ...params).toArray();
        return rows[0] as T | undefined;
      },
      all: <T = Record<string, unknown>>(...params: SqlValue[]): T[] => {
        return storage.sql.exec(query, ...params).toArray() as T[];
      },
    }),
  };
  return {
    sql,
    transaction: <T>(fn: () => T): T => storage.transactionSync(fn),
  };
}
