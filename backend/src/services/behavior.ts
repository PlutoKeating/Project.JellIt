// 行为/行动路由的输入解析与响应整形。
// 校验只做合同允许的字段；正文不进入行为流，行动回执只暴露稳定来源 ID 与状态。
import {
  ACTION_SCHEMA_VERSION,
  DEFAULT_EVENT_LIMIT,
  MAX_EVENT_LIMIT,
  type HandoffDeleteInput,
  type HandoffInput,
} from '../do/behavior';
import { BadRequestError, sha256Hex } from '../do/tx';
import type { DeliveryInput, FeedbackInput } from '../store/user-store';

const DELIVERY_STATUSES = new Set(['delivered', 'failed', 'opened']);
const MAX_SOURCE_FIELD = 256;

function stringField(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new BadRequestError(`${name} is required`);
  const text = value.trim();
  if (text.length > MAX_SOURCE_FIELD) throw new BadRequestError(`${name} is too long`);
  return text;
}

function optionalString(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new BadRequestError('expected a string');
  return value;
}

function integerQuery(raw: string | undefined, name: string, fallback?: number): number {
  if (raw === undefined || raw === '') {
    if (fallback !== undefined) return fallback;
    throw new BadRequestError(`${name} is required`);
  }
  if (!/^\d+$/.test(raw)) throw new BadRequestError(`${name} must be a non-negative integer`);
  return Number(raw);
}

export function parseEventQuery(query: Record<string, string | undefined>): { after: number; limit: number } {
  const after = integerQuery(query.after, 'after');
  const limit = integerQuery(query.limit, 'limit', DEFAULT_EVENT_LIMIT);
  if (limit < 1 || limit > MAX_EVENT_LIMIT) {
    throw new BadRequestError(`limit must be between 1 and ${MAX_EVENT_LIMIT}`);
  }
  return { after, limit };
}

export function parseDeliveryBody(body: Record<string, unknown>): DeliveryInput {
  const status = body.status === undefined ? 'delivered' : String(body.status);
  if (!DELIVERY_STATUSES.has(status)) throw new BadRequestError(`invalid delivery status: ${status}`);
  return {
    eventId: stringField(body.event_id, 'event_id'),
    nudgeId: stringField(body.nudge_id, 'nudge_id'),
    status,
    channel: optionalString(body.channel),
    receiptId: optionalString(body.receipt_id),
    occurredAt: optionalString(body.occurred_at),
  };
}

export function parseFeedbackBody(body: Record<string, unknown>): FeedbackInput {
  const rating = body.rating === undefined || body.rating === null ? null : Number(body.rating);
  if (rating !== null && !Number.isFinite(rating)) throw new BadRequestError('rating must be a number');
  const eventId = optionalString(body.event_id);
  const explicitId = optionalString(body.feedback_id);
  // 同一 event_id 不带显式 feedback_id 时，用确定性聚合 ID 重放，而不是生成新 UUID 后冲突。
  const feedbackId = explicitId ?? (eventId ? `fb_${sha256Hex(`feedback\u0000${eventId}`).slice(0, 32)}` : undefined);
  return {
    eventId,
    feedbackId,
    decisionId: body.decision_id === undefined || body.decision_id === null ? null : stringField(body.decision_id, 'decision_id'),
    feedbackType: optionalString(body.feedback_type),
    rating,
    comment: body.comment === undefined || body.comment === null ? null : String(body.comment),
  };
}

function checkSchemaVersion(body: Record<string, unknown>): void {
  if (body.schema_version !== undefined && body.schema_version !== ACTION_SCHEMA_VERSION) {
    throw new BadRequestError(`unsupported schema_version: ${String(body.schema_version)}`);
  }
}

function parseSourceRevision(value: unknown): number {
  const revision = Number(value);
  if (!Number.isInteger(revision) || revision < 1) throw new BadRequestError('source_revision must be a positive integer');
  return revision;
}

export function parseHandoffBody(body: Record<string, unknown>): HandoffInput {
  checkSchemaVersion(body);
  const derived = body.derived;
  if (!derived || typeof derived !== 'object' || Array.isArray(derived)) {
    throw new BadRequestError('derived is required');
  }
  const derivedObject = derived as Record<string, unknown>;

  return {
    idempotencyKey: stringField(body.idempotency_key, 'idempotency_key'),
    sourceProduct: stringField(body.source_product, 'source_product'),
    sourceItemId: stringField(body.source_item_id, 'source_item_id'),
    sourceRevision: parseSourceRevision(body.source_revision),
    derived: {
      title: stringField(derivedObject.title, 'derived.title'),
      dueAt:
        derivedObject.due_at === undefined
          ? undefined
          : derivedObject.due_at === null
            ? null
            : String(derivedObject.due_at),
      category: derivedObject.category === undefined ? undefined : optionalString(derivedObject.category),
    },
  };
}

export interface HandoffCancelInput {
  idempotencyKey: string;
  sourceProduct: string;
  sourceItemId: string;
  sourceRevision?: number;
}

export function parseHandoffCancelBody(body: Record<string, unknown>): HandoffCancelInput {
  checkSchemaVersion(body);
  return {
    idempotencyKey: stringField(body.idempotency_key, 'idempotency_key'),
    sourceProduct: stringField(body.source_product, 'source_product'),
    sourceItemId: stringField(body.source_item_id, 'source_item_id'),
    sourceRevision: body.source_revision === undefined ? undefined : parseSourceRevision(body.source_revision),
  };
}

export function parseHandoffDeleteBody(body: Record<string, unknown>): HandoffDeleteInput {
  checkSchemaVersion(body);
  return {
    idempotencyKey: stringField(body.idempotency_key, 'idempotency_key'),
    sourceProduct: stringField(body.source_product, 'source_product'),
    sourceItemId: stringField(body.source_item_id, 'source_item_id'),
    sourceRevision: body.source_revision === undefined ? undefined : parseSourceRevision(body.source_revision),
  };
}
