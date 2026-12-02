// Task 7：行为/行动合同夹具。
// 服务端字段常量与 docs/contracts/*.json 必须一致；真实事件/回执必须落在夹具允许的字段内，
// 墓碑只含 ID/类型/时间，且事件与回执默认不出现正文、标题、记忆或聊天文本。
import { afterEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ACTION_CANCEL_REQUEST_FIELDS,
  ACTION_HANDOFF_DERIVED_FIELDS,
  ACTION_HANDOFF_REQUEST_FIELDS,
  ACTION_RECEIPT_FIELDS,
  ACTION_SCHEMA_VERSION,
  ACTION_STATES,
  ACTION_TERMINAL_STATES,
  BEHAVIOR_DELETION_RECEIPT_FIELDS,
  BEHAVIOR_EVENT_FIELDS,
  BEHAVIOR_PAGE_FIELDS,
  BEHAVIOR_SCHEMA_VERSION,
  BEHAVIOR_SNAPSHOT_FIELDS,
  BEHAVIOR_SNAPSHOT_ITEM_FIELDS,
  BEHAVIOR_SOURCE_FIELDS,
  BEHAVIOR_TOMBSTONE_FIELDS,
} from '../src/do/behavior';
import { UserStore } from '../src/store/user-store';
import { openNodeStorage } from './helpers/node-storage';

const HERE = dirname(fileURLToPath(import.meta.url));
const CONTRACT_DIR = resolve(HERE, '../../docs/contracts');

const behaviorContract = JSON.parse(readFileSync(resolve(CONTRACT_DIR, 'jellit.behavior.v1.json'), 'utf8')) as Record<
  string,
  any
>;
const actionContract = JSON.parse(readFileSync(resolve(CONTRACT_DIR, 'jellit.action.v1.json'), 'utf8')) as Record<
  string,
  any
>;

const FORBIDDEN = [
  'title',
  'raw_text',
  'chat_text',
  'memory_content',
  'agent_memories',
  'comment',
  'content',
  'text',
];
const CONTENT_SENTINEL = 'CONTRACT-SENTINEL-4b21';

let closers: (() => void)[] = [];
afterEach(() => {
  for (const close of closers) close();
  closers = [];
});

function setup() {
  const opened = openNodeStorage();
  closers.push(() => opened.db.close());
  const store = new UserStore(opened.storage);
  return { store, db: opened.db };
}

function assertNoForbidden(value: unknown, path = '$'): void {
  if (value === null || value === undefined) return;
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoForbidden(item, `${path}[${index}]`));
    return;
  }
  if (typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    expect(FORBIDDEN, `${path}.${key} must not be part of the public contract`).not.toContain(key);
    assertNoForbidden(child, `${path}.${key}`);
  }
}

describe('jellit.behavior.v1 合同夹具', () => {
  it('夹具冻结的字段与代码常量一致，并声明拒绝正文的默认边界', () => {
    expect(behaviorContract.schema_version).toBe(BEHAVIOR_SCHEMA_VERSION);
    expect(behaviorContract.frozen_fields.event).toEqual(BEHAVIOR_EVENT_FIELDS);
    expect(behaviorContract.frozen_fields.tombstone).toEqual(BEHAVIOR_TOMBSTONE_FIELDS);
    expect(behaviorContract.frozen_fields.snapshot_page).toEqual(BEHAVIOR_SNAPSHOT_FIELDS);
    expect(behaviorContract.frozen_fields.snapshot_item).toEqual(BEHAVIOR_SNAPSHOT_ITEM_FIELDS);
    expect(behaviorContract.frozen_fields.source).toEqual(BEHAVIOR_SOURCE_FIELDS);
    expect(behaviorContract.frozen_fields.deletion_receipt).toEqual(BEHAVIOR_DELETION_RECEIPT_FIELDS);
    expect(behaviorContract.frozen_fields.event_page).toEqual(BEHAVIOR_PAGE_FIELDS);
    for (const field of FORBIDDEN) expect(behaviorContract.forbidden_by_default).toContain(field);
    expect(behaviorContract.limits).toMatchObject({ default: 100, max: 500 });
    expect(behaviorContract.errors).toMatchObject({
      missing_after: 400,
      cursor_too_old: 410,
      cursor_ahead: 409,
    });
  });

  it('真实事件页与墓碑完全落在夹具字段内，且不含正文', () => {
    const { store } = setup();
    const captured = store.capture({ eventId: 'evt-contract-capture', rawText: CONTENT_SENTINEL, title: CONTENT_SENTINEL });
    store.openWindow({
      eventId: 'evt-contract-window',
      itemId: captured.item!.id,
      windowStart: '2026-12-02T09:00:00.000Z',
      windowEnd: '2026-12-02T11:00:00.000Z',
      reasonCode: 'manual_window',
      reasonText: '现在顺手',
    });
    store.deleteItem({ eventId: 'evt-contract-delete', itemId: captured.item!.id });

    const page = store.listBehaviorEvents({ after: 0, limit: 100 });
    expect(Object.keys(page).sort()).toEqual([...BEHAVIOR_PAGE_FIELDS].sort());
    for (const event of page.events) {
      if (event.tombstone) {
        expect(Object.keys(event).sort()).toEqual([...BEHAVIOR_TOMBSTONE_FIELDS].sort());
      } else {
        expect(Object.keys(event).sort()).toEqual([...BEHAVIOR_EVENT_FIELDS].sort());
      }
      expect(JSON.stringify(event)).not.toContain(CONTENT_SENTINEL);
      assertNoForbidden(event);
    }

    const snapshot = store.behaviorSnapshot();
    expect(Object.keys(snapshot).sort()).toEqual([...BEHAVIOR_SNAPSHOT_FIELDS].sort());
    for (const item of snapshot.items) {
      expect(Object.keys(item).sort()).toEqual([...BEHAVIOR_SNAPSHOT_ITEM_FIELDS].sort());
    }
    expect(JSON.stringify(snapshot)).not.toContain(CONTENT_SENTINEL);
  });

  it('item.updated 只带字段名与安全状态，绝不复制标题/正文', () => {
    const { store } = setup();
    const captured = store.capture({ eventId: 'evt-contract-update-capture', rawText: '原始正文', title: '原标题' });
    store.updateItem({
      eventId: 'evt-contract-update',
      itemId: captured.item!.id,
      patch: { title: CONTENT_SENTINEL, category: 'chore', due_at: '2026-12-24T00:00:00.000Z' },
    });

    const page = store.listBehaviorEvents({ after: 0, limit: 100 });
    const updated = page.events.find((event) => event.kind === 'item.updated');
    expect(updated).toBeTruthy();
    expect(updated!.payload).toMatchObject({
      item_id: captured.item!.id,
      changed_fields: expect.arrayContaining(['title', 'category', 'due_at']),
    });
    expect(JSON.stringify(updated)).not.toContain(CONTENT_SENTINEL);
    expect(JSON.stringify(updated)).not.toContain('原标题');
    assertNoForbidden(updated);
  });
});

describe('jellit.action.v1 合同夹具', () => {
  it('夹具冻结托付请求、回执、状态与幂等规则', () => {
    expect(actionContract.schema_version).toBe(ACTION_SCHEMA_VERSION);
    expect(actionContract.request_fields).toEqual(ACTION_HANDOFF_REQUEST_FIELDS);
    expect(actionContract.derived_fields).toEqual(ACTION_HANDOFF_DERIVED_FIELDS);
    expect(actionContract.cancel_request_fields).toEqual(ACTION_CANCEL_REQUEST_FIELDS);
    expect(actionContract.receipt_fields).toEqual(ACTION_RECEIPT_FIELDS);
    expect(actionContract.states).toEqual(ACTION_STATES);
    expect(actionContract.terminal_states).toEqual(ACTION_TERMINAL_STATES);
    expect(actionContract.rules).toMatchObject({
      accepted_state: 'parked',
      same_idempotency_key_replays: true,
      source_revision_updates_derived_unless_user_edited: ['title', 'due_at', 'category'],
      never_revives: ['done', 'abandoned', 'muted'],
      source_cancel_stops_future_windows: true,
      source_privacy_delete_removes_content_and_binding: true,
      issuer_mapping: false,
    });
  });

  it('真实托付回执只含夹具字段，来源稳定 ID 保留，且不含派生正文', () => {
    const { store } = setup();
    const receipt = store.handoff({
      idempotencyKey: 'contract-handoff-1',
      sourceProduct: 'sayit',
      sourceItemId: 'record-contract',
      sourceRevision: 1,
      derived: { title: CONTENT_SENTINEL, dueAt: '2026-12-11T00:00:00.000Z', category: 'life' },
    });

    expect(Object.keys(receipt).sort()).toEqual([...ACTION_RECEIPT_FIELDS].sort());
    expect(receipt).toMatchObject({
      schema_version: ACTION_SCHEMA_VERSION,
      source_product: 'sayit',
      source_item_id: 'record-contract',
      source_revision: 1,
      state: 'parked',
      tombstone: false,
    });
    expect(JSON.stringify(receipt)).not.toContain(CONTENT_SENTINEL);
    assertNoForbidden(receipt);

    const replay = store.handoff({
      idempotencyKey: 'contract-handoff-1',
      sourceProduct: 'sayit',
      sourceItemId: 'record-contract',
      sourceRevision: 1,
      derived: { title: CONTENT_SENTINEL, dueAt: '2026-12-11T00:00:00.000Z', category: 'life' },
    });
    expect(replay).toEqual(receipt);
  });
});
