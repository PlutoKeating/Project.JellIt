// 每用户 DO 的领域事务：领域写 + 事件 + 修订 + outbox 同事务；
// 事件 ID 先查后写，同 ID 同内容返回原结果，同 ID 不同内容冲突；墓碑不带正文。
import { afterEach, describe, expect, it } from 'vitest';
import { ConflictError } from '../src/do/tx';
import type { SqlDb } from '../src/do/tx';
import { UserStore } from '../src/store/user-store';
import { openNodeStorage } from './helpers/node-storage';

let closers: (() => void)[] = [];
afterEach(() => {
  for (const close of closers) close();
  closers = [];
});

function setup() {
  const { db, storage } = openNodeStorage();
  closers.push(() => db.close());
  const store = new UserStore(storage);
  return { db, storage, sql: storage.sql, store };
}

function count(sql: SqlDb, table: string): number {
  return Number(sql.prepare(`SELECT count(*) AS c FROM ${table}`).get<{ c: number }>()?.c ?? 0);
}

function event(sql: SqlDb, eventId: string) {
  return sql.prepare('SELECT * FROM behavior_events WHERE event_id = ?').get<Record<string, unknown>>(eventId);
}

describe('UserHub domain transactions', () => {
  it('capture writes the item, event, revision, cursor and outbox in one transaction', () => {
    const { store, sql } = setup();
    const out = store.capture({
      eventId: 'evt-capture',
      rawText: '月底还信用卡',
      category: 'bill',
      dueAt: '2026-12-10T00:00:00.000Z',
    });

    expect(out.eventId).toBe('evt-capture');
    expect(out.cursor).toBe(1);
    expect(out.revision).toBe(1);
    expect(out.status).toBe('parked');
    expect(out.item!.title).toBe('月底还信用卡');
    expect(out.item!.category).toBe('bill');
    expect(out.item!.due_at).toBe('2026-12-10T00:00:00.000Z');
    expect(count(sql, 'items')).toBe(1);

    const row = event(sql, 'evt-capture');
    expect(row?.kind).toBe('item.created');
    expect(row?.aggregate_type).toBe('item');
    expect(row?.aggregate_id).toBe(out.item!.id);
    expect(row?.revision).toBe(1);
    expect(row?.cursor).toBe(1);
    expect(String(row?.payload)).toContain('bill');
    expect(String(row?.payload)).not.toContain('月底还信用卡');
    expect(count(sql, 'outbox')).toBe(1);

    const aggregate = sql
      .prepare('SELECT revision FROM behavior_aggregates WHERE aggregate_type = ? AND aggregate_id = ?')
      .get<{ revision: number }>('item', out.item!.id);
    expect(aggregate?.revision).toBe(1);
  });

  it('replays an exact retry with the returned item ID; an omitted ID conflicts', () => {
    const { store, sql } = setup();
    const first = store.capture({ eventId: 'evt-dup', rawText: '交水费', category: 'bill' });
    const second = store.capture({ eventId: 'evt-dup', itemId: first.item!.id, rawText: '交水费', category: 'bill' });

    expect(second.eventId).toBe('evt-dup');
    expect(second.cursor).toBe(first.cursor);
    expect(second.revision).toBe(first.revision);
    expect(second.item!.id).toBe(first.item!.id);
    expect(count(sql, 'items')).toBe(1);
    expect(count(sql, 'behavior_events')).toBe(1);
    expect(count(sql, 'outbox')).toBe(1);

    // 省略返回的 ID 会生成新的聚合 ID，不能当作重放。
    expect(() => store.capture({ eventId: 'evt-dup', rawText: '交水费', category: 'bill' })).toThrow(ConflictError);
    expect(count(sql, 'items')).toBe(1);
    expect(count(sql, 'behavior_events')).toBe(1);
  });

  it('replays decide and feedback exact retries with the returned IDs', () => {
    const { store, sql } = setup();
    const captured = store.capture({ eventId: 'evt-retry-capture', rawText: '重试决定' });

    const first = store.decide({ eventId: 'evt-retry-decide', itemId: captured.item!.id, decision: 'later' });
    const second = store.decide({
      eventId: 'evt-retry-decide',
      decisionId: first.decisionId,
      itemId: captured.item!.id,
      decision: 'later',
    });
    expect(second.decisionId).toBe(first.decisionId);
    expect(second.status).toBe(first.status);
    expect(count(sql, 'decisions')).toBe(1);

    const feedback = store.recordFeedback({ eventId: 'evt-retry-feedback', decisionId: first.decisionId, rating: 5 });
    const replay = store.recordFeedback({
      eventId: 'evt-retry-feedback',
      feedbackId: feedback.feedbackId,
      decisionId: first.decisionId,
      rating: 5,
    });
    expect(replay.feedbackId).toBe(feedback.feedbackId);
    expect(count(sql, 'feedback')).toBe(1);
  });

  it('conflicts when the same event ID changes the aggregate ID, authority or source', () => {
    const { store, sql } = setup();
    store.capture({ eventId: 'evt-envelope', itemId: 'item-envelope-a', rawText: '同一件事', category: 'bill' });

    expect(() =>
      store.capture({ eventId: 'evt-envelope', itemId: 'item-envelope-b', rawText: '同一件事', category: 'bill' }),
    ).toThrow(ConflictError);
    expect(() =>
      store.capture({
        eventId: 'evt-envelope',
        itemId: 'item-envelope-a',
        rawText: '同一件事',
        category: 'bill',
        authority: 'system_fact',
      }),
    ).toThrow(ConflictError);
    expect(() =>
      store.capture({
        eventId: 'evt-envelope',
        itemId: 'item-envelope-a',
        rawText: '同一件事',
        category: 'bill',
        source: { type: 'calendar', id: 'cal-envelope', revision: 1 },
      }),
    ).toThrow(ConflictError);

    expect(count(sql, 'items')).toBe(1);
    expect(count(sql, 'behavior_events')).toBe(1);
    expect(count(sql, 'outbox')).toBe(1);
  });

  it('rejects the same event ID with different content before any domain write', () => {
    const { store, sql } = setup();
    store.capture({ eventId: 'evt-conflict', rawText: '第一版' });

    expect(() => store.capture({ eventId: 'evt-conflict', rawText: '第二版' })).toThrow(ConflictError);
    expect(count(sql, 'items')).toBe(1);
    expect(count(sql, 'behavior_events')).toBe(1);
    expect(count(sql, 'outbox')).toBe(1);
  });

  it('rolls back domain state, event, revision and outbox when a later statement fails', () => {
    const { store, sql } = setup();
    const item = store.capture({ eventId: 'evt-base', rawText: '基础事项' });
    const before = sql.prepare('SELECT head_cursor FROM behavior_cursors WHERE id = 1').get<{ head_cursor: number }>();
    const eventsBefore = count(sql, 'behavior_events');

    expect(() =>
      store.createNudge({
        eventId: 'evt-rollback',
        itemId: item.item!.id,
        channel: 'push',
        title: '提醒标题',
        body: '提醒正文',
        options: [{ code: 'now', label: null as unknown as string, actionType: 'none' }],
      }),
    ).toThrow();

    expect(count(sql, 'nudges')).toBe(0);
    expect(count(sql, 'nudge_options')).toBe(0);
    expect(count(sql, 'behavior_events')).toBe(eventsBefore);
    expect(event(sql, 'evt-rollback')).toBeUndefined();
    expect(count(sql, 'outbox')).toBe(1);
    expect(sql.prepare('SELECT head_cursor FROM behavior_cursors WHERE id = 1').get<{ head_cursor: number }>()?.head_cursor).toBe(
      before?.head_cursor,
    );
  });

  it('updates an item without putting raw text into the event payload', () => {
    const { store, sql } = setup();
    const captured = store.capture({ eventId: 'evt-before-update', rawText: '原始正文', title: '原标题' });

    const updated = store.updateItem({
      eventId: 'evt-update',
      itemId: captured.item!.id,
      patch: { title: '新标题', raw_text: '新正文' },
    });

    expect(updated.item?.title).toBe('新标题');
    expect(updated.item?.raw_text).toBe('新正文');
    const row = event(sql, 'evt-update');
    expect(row?.kind).toBe('item.updated');
    expect(row?.revision).toBe(2);
    // 行为事件只带字段名与安全状态，不复制标题或正文。
    expect(JSON.parse(String(row?.payload))).toMatchObject({
      item_id: captured.item!.id,
      changed_fields: expect.arrayContaining(['title', 'raw_text']),
    });
    expect(String(row?.payload)).not.toContain('新标题');
    expect(String(row?.payload)).not.toContain('新正文');
    expect(String(row?.payload)).not.toContain('原始正文');
  });

  it('deletes an item with a content-free tombstone that survives the row', () => {
    const { store, sql } = setup();
    const captured = store.capture({ eventId: 'evt-capture-delete', rawText: '要删除的正文', title: '删除我' });

    const deleted = store.deleteItem({ eventId: 'evt-delete', itemId: captured.item!.id });
    expect(deleted.deleted).toBe(true);
    expect(count(sql, 'items')).toBe(0);

    const row = event(sql, 'evt-delete');
    expect(row?.kind).toBe('item.deleted');
    expect(row?.tombstone).toBe(1);
    expect(row?.payload).toBeNull();
    const serialized = JSON.stringify(row);
    expect(serialized).not.toContain('要删除的正文');
    expect(serialized).not.toContain('删除我');

    const replay = store.deleteItem({ eventId: 'evt-delete', itemId: captured.item!.id });
    expect(replay.deleted).toBe(true);
    expect(count(sql, 'behavior_events')).toBe(2);
  });

  it('keeps terminal items terminal and does not record a second decision', () => {
    const { store, sql } = setup();
    const captured = store.capture({ eventId: 'evt-capture-terminal', rawText: '完成这件事' });

    const done = store.decide({ eventId: 'evt-done', itemId: captured.item!.id, decision: 'now' });
    expect(done.status).toBe('done');
    expect(done.decisionId).toBeTruthy();

    expect(() => store.decide({ eventId: 'evt-later-after-done', itemId: captured.item!.id, decision: 'later' })).toThrow(
      ConflictError,
    );
    expect(count(sql, 'decisions')).toBe(1);
    expect(sql.prepare('SELECT status, closed_at FROM items WHERE id = ?').get<{ status: string; closed_at: string | null }>(captured.item!.id)).toEqual(
      expect.objectContaining({ status: 'done', closed_at: expect.any(String) }),
    );
  });

  it('carries the source product type in the behavior event source', () => {
    const { store, sql } = setup();
    const captured = store.capture({
      eventId: 'evt-source-type',
      rawText: '来自日历的事项',
      source: { type: 'calendar', id: 'cal-type', revision: 3 },
    });

    const source = JSON.parse(String(event(sql, 'evt-source-type')?.source)) as Record<string, unknown>;
    expect(source).toMatchObject({ type: 'calendar', objectId: 'cal-type', revision: 3 });
    expect(JSON.parse(String(captured.item!.behavior_source))).toMatchObject({ type: 'calendar', objectId: 'cal-type' });
  });

  it('does not let a source cancellation rewrite done or abandoned items', () => {
    const { store, sql } = setup();
    const before = count(sql, 'behavior_events');

    for (const [decision, expected] of [
      ['now', 'done'],
      ['drop', 'abandoned'],
    ] as const) {
      const captured = store.capture({
        eventId: `evt-terminal-source-${decision}`,
        rawText: `已经${expected}的事项`,
        source: { type: 'calendar', id: `cal-${decision}`, revision: 1 },
      });
      store.decide({ eventId: `evt-terminal-decision-${decision}`, itemId: captured.item!.id, decision });
      const result = store.cancelFromSource({
        eventId: `evt-terminal-cancel-${decision}`,
        source: { type: 'calendar', id: `cal-${decision}` },
      });
      expect(result).toEqual({ cancelled: false, reason: 'terminal' });
      expect(sql.prepare('SELECT status FROM items WHERE id = ?').get<{ status: string }>(captured.item!.id)?.status).toBe(expected);
    }

    // 两次取消都没有写事件。
    expect(count(sql, 'behavior_events')).toBe(before + 4);
  });

  it('rejects new windows and nudges for terminal items', () => {
    const { store, sql } = setup();
    const captured = store.capture({ eventId: 'evt-terminal-target', rawText: '已经完成的事项' });
    store.decide({ eventId: 'evt-terminal-target-done', itemId: captured.item!.id, decision: 'now' });
    const eventsBefore = count(sql, 'behavior_events');

    expect(() =>
      store.openWindow({
        eventId: 'evt-terminal-window',
        itemId: captured.item!.id,
        windowStart: '2026-12-02T09:00:00.000Z',
        windowEnd: '2026-12-02T11:00:00.000Z',
        reasonCode: 'manual_window',
        reasonText: '现在顺手',
      }),
    ).toThrow(ConflictError);
    expect(() =>
      store.createNudge({
        eventId: 'evt-terminal-nudge',
        itemId: captured.item!.id,
        channel: 'push',
        title: '提醒',
        body: '正文',
        options: [{ code: 'now', label: '现在做', actionType: 'none' }],
      }),
    ).toThrow(ConflictError);

    expect(count(sql, 'windows')).toBe(0);
    expect(count(sql, 'nudges')).toBe(0);
    expect(count(sql, 'behavior_events')).toBe(eventsBefore);
  });

  it('keeps result_json and behavior payloads free of item text', () => {
    const { store, sql } = setup();
    const raw = 'RAW-TEXT-SENTINEL-8b41';
    const title = 'TITLE-SENTINEL-8b41';
    const nudgeTitle = 'NUDGE-TITLE-SENTINEL-8b41';
    const nudgeBody = 'NUDGE-BODY-SENTINEL-8b41';
    const decisionReason = 'DECISION-REASON-SENTINEL-8b41';
    const feedbackComment = 'FEEDBACK-COMMENT-SENTINEL-8b41';
    const captured = store.capture({ eventId: 'evt-no-text-capture', rawText: raw, title });

    const opened = store.openWindow({
      eventId: 'evt-no-text-window',
      itemId: captured.item!.id,
      windowStart: '2026-12-02T09:00:00.000Z',
      windowEnd: '2026-12-02T11:00:00.000Z',
      reasonCode: 'manual_window',
      reasonText: '现在顺手',
    });
    const nudged = store.createNudge({
      eventId: 'evt-no-text-nudge',
      itemId: captured.item!.id,
      windowId: opened.window!.id,
      channel: 'push',
      title: nudgeTitle,
      body: nudgeBody,
      options: [{ code: 'now', label: '现在做', actionType: 'none' }],
    });
    const decided = store.decide({
      eventId: 'evt-no-text-decision',
      itemId: captured.item!.id,
      decision: 'later',
      reason: decisionReason,
    });
    store.recordFeedback({ eventId: 'evt-no-text-feedback', decisionId: decided.decisionId, comment: feedbackComment });
    store.recordDelivery({ eventId: 'evt-no-text-delivery', nudgeId: nudged.nudgeId, status: 'delivered' });

    const rows = sql
      .prepare('SELECT kind, payload, result_json FROM behavior_events')
      .all<{ kind: string; payload: string | null; result_json: string | null }>();
    expect(rows.length).toBeGreaterThanOrEqual(6);
    const sentinels = [raw, title, nudgeTitle, nudgeBody, decisionReason, feedbackComment];
    for (const row of rows) {
      expect(row.result_json).not.toBeNull();
      for (const sentinel of sentinels) {
        expect(JSON.stringify(row)).not.toContain(sentinel);
        expect(JSON.stringify(JSON.parse(String(row.result_json)))).not.toContain(sentinel);
      }
      const result = JSON.parse(String(row.result_json)) as Record<string, unknown>;
      expect(result).toHaveProperty('revision');
    }
  });

  it('writes window, nudge, decision, feedback and delivery events with monotonic cursors', () => {
    const { store, sql } = setup();
    const captured = store.capture({ eventId: 'evt-flow-capture', rawText: '走完整条流程' });

    const opened = store.openWindow({
      eventId: 'evt-window',
      itemId: captured.item!.id,
      windowStart: '2026-12-02T09:00:00.000Z',
      windowEnd: '2026-12-02T11:00:00.000Z',
      fitScore: 0.9,
      reasonCode: 'manual_window',
      reasonText: '现在顺手',
    });
    expect(opened.window!.status).toBe('served');

    const nudged = store.createNudge({
      eventId: 'evt-nudge',
      itemId: captured.item!.id,
      windowId: opened.window!.id,
      channel: 'push',
      title: '提醒',
      body: '正文',
      options: [
        { code: 'now', label: '现在做', actionType: 'none' },
        { code: 'later', label: '晚点', actionType: 'none' },
      ],
    });
    expect(count(sql, 'nudge_options')).toBe(2);

    const decided = store.decide({
      eventId: 'evt-decision',
      itemId: captured.item!.id,
      nudgeId: nudged.nudgeId,
      decision: 'later',
    });
    expect(decided.status).toBe('parked');

    const feedback = store.recordFeedback({
      eventId: 'evt-feedback',
      decisionId: decided.decisionId,
      feedbackType: 'explicit',
      rating: 4,
      comment: '这个节奏可以',
    });
    expect(feedback.feedbackId).toBeTruthy();

    const decisionsBefore = count(sql, 'decisions');
    const delivered = store.recordDelivery({ eventId: 'evt-delivered', nudgeId: nudged.nudgeId, status: 'delivered' });
    expect(delivered.status).toBe('delivered');
    expect(count(sql, 'decisions')).toBe(decisionsBefore);
    expect(sql.prepare('SELECT sent_at FROM nudges WHERE id = ?').get<{ sent_at: string | null }>(nudged.nudgeId)?.sent_at).toBeTruthy();

    const deliveryRow = event(sql, 'evt-delivered');
    expect(deliveryRow?.kind).toBe('nudge.delivered');
    expect(deliveryRow?.authority).toBe('delivery_receipt');

    const cursors = sql
      .prepare('SELECT cursor FROM behavior_events ORDER BY cursor ASC')
      .all<{ cursor: number }>()
      .map((row) => row.cursor);
    expect(cursors).toEqual([...cursors].sort((a, b) => a - b));
    expect(new Set(cursors).size).toBe(cursors.length);
  });

  it('replays delivery before domain lookup and conflicts on a different nudge or channel', () => {
    const { store, sql } = setup();
    const captured = store.capture({ eventId: 'evt-delivery-capture', rawText: '投递事项' });
    const opened = store.openWindow({
      eventId: 'evt-delivery-window',
      itemId: captured.item!.id,
      windowStart: '2026-12-02T09:00:00.000Z',
      windowEnd: '2026-12-02T11:00:00.000Z',
      reasonCode: 'manual_window',
      reasonText: '现在顺手',
    });
    for (const nudgeId of ['nudge-a', 'nudge-b']) {
      store.createNudge({
        eventId: `evt-delivery-${nudgeId}`,
        nudgeId,
        itemId: captured.item!.id,
        windowId: opened.window!.id,
        channel: 'push',
        title: '提醒',
        body: '正文',
        options: [{ code: 'now', label: '现在做', actionType: 'none' }],
      });
    }

    const firstAt = '2026-12-02T10:00:00.000Z';
    const first = store.recordDelivery({
      eventId: 'evt-delivery',
      nudgeId: 'nudge-a',
      channel: 'push',
      status: 'delivered',
      occurredAt: firstAt,
    });
    expect(first.status).toBe('delivered');
    const eventsBefore = count(sql, 'behavior_events');
    const outboxBefore = count(sql, 'outbox');

    // occurredAt 属于事件时间，不是幂等内容：重试时钟变化仍应重放。
    const replay = store.recordDelivery({
      eventId: 'evt-delivery',
      nudgeId: 'nudge-a',
      channel: 'push',
      status: 'delivered',
      occurredAt: '2026-12-02T10:05:00.000Z',
    });
    expect(replay.status).toBe('delivered');
    expect(count(sql, 'behavior_events')).toBe(eventsBefore);
    expect(sql.prepare('SELECT sent_at FROM nudges WHERE id = ?').get<{ sent_at: string | null }>('nudge-a')?.sent_at).toBe(firstAt);

    expect(() =>
      store.recordDelivery({ eventId: 'evt-delivery', nudgeId: 'nudge-b', channel: 'push', status: 'delivered' }),
    ).toThrow(ConflictError);
    expect(() =>
      store.recordDelivery({ eventId: 'evt-delivery', nudgeId: 'nudge-a', channel: 'email', status: 'delivered' }),
    ).toThrow(ConflictError);
    expect(() =>
      store.recordDelivery({ eventId: 'evt-delivery', nudgeId: 'nudge-a', channel: 'push', status: 'failed' }),
    ).toThrow(ConflictError);
    // 不存在的 nudge 也必须是 409，而不是先查库返回 404。
    expect(() =>
      store.recordDelivery({ eventId: 'evt-delivery', nudgeId: 'nudge-missing', channel: 'push', status: 'delivered' }),
    ).toThrow(ConflictError);

    expect(count(sql, 'behavior_events')).toBe(eventsBefore);
    expect(count(sql, 'outbox')).toBe(outboxBefore);
    expect(sql.prepare('SELECT sent_at FROM nudges WHERE id = ?').get<{ sent_at: string | null }>('nudge-b')?.sent_at).toBeNull();
  });

  it('replays cancellation before source lookup and reports missing source/terminal separately', () => {
    const { store, sql } = setup();
    const first = store.capture({
      eventId: 'evt-cancel-source-a',
      rawText: '来源 A',
      source: { type: 'calendar', id: 'cal-a', revision: 1 },
    });
    const second = store.capture({
      eventId: 'evt-cancel-source-b',
      rawText: '来源 B',
      source: { type: 'calendar', id: 'cal-b', revision: 1 },
    });

    const cancelled = store.cancelFromSource({ eventId: 'evt-cancel-replay', source: { type: 'calendar', id: 'cal-a' } });
    expect(cancelled.cancelled).toBe(true);
    const eventsBefore = count(sql, 'behavior_events');
    const outboxBefore = count(sql, 'outbox');

    const replay = store.cancelFromSource({ eventId: 'evt-cancel-replay', source: { type: 'calendar', id: 'cal-a' } });
    expect(replay.cancelled).toBe(true);
    expect(count(sql, 'behavior_events')).toBe(eventsBefore);
    expect(count(sql, 'outbox')).toBe(outboxBefore);

    expect(() =>
      store.cancelFromSource({ eventId: 'evt-cancel-replay', source: { type: 'calendar', id: 'cal-b' } }),
    ).toThrow(ConflictError);
    // 没有 source link 的另一个来源也必须先判 409，而不是返回 source_not_found。
    expect(() =>
      store.cancelFromSource({ eventId: 'evt-cancel-replay', source: { type: 'calendar', id: 'cal-missing' } }),
    ).toThrow(ConflictError);
    expect(count(sql, 'behavior_events')).toBe(eventsBefore);
    expect(sql.prepare('SELECT status FROM items WHERE id = ?').get<{ status: string }>(second.item!.id)?.status).toBe('parked');
    expect(sql.prepare('SELECT status FROM items WHERE id = ?').get<{ status: string }>(first.item!.id)?.status).toBe('cancelled');

    expect(
      store.cancelFromSource({ eventId: 'evt-cancel-missing', source: { type: 'calendar', id: 'cal-missing' } }),
    ).toEqual({ cancelled: false, reason: 'source_not_found' });
  });

  it('returns the minimal replay payload after the domain row is deleted', () => {
    const { store, sql } = setup();
    const captured = store.capture({ eventId: 'evt-gone-capture', itemId: 'item-gone', rawText: '会被删除', title: '标题' });
    store.deleteItem({ eventId: 'evt-gone-delete-capture', itemId: captured.item!.id });

    const captureReplay = store.capture({ eventId: 'evt-gone-capture', itemId: 'item-gone', rawText: '会被删除', title: '标题' });
    expect(captureReplay.item).toBeNull();
    expect(captureReplay.item_id).toBe('item-gone');
    expect(captureReplay.status).toBe('parked');
    expect(String(event(sql, 'evt-gone-capture')?.result_json)).not.toContain('会被删除');

    const forUpdate = store.capture({ eventId: 'evt-gone-update-capture', itemId: 'item-gone-update', rawText: '更新后删除', title: '标题' });
    store.updateItem({ eventId: 'evt-gone-update', itemId: forUpdate.item!.id, patch: { title: '新标题' } });
    store.deleteItem({ eventId: 'evt-gone-delete-update', itemId: forUpdate.item!.id });
    const updateReplay = store.updateItem({ eventId: 'evt-gone-update', itemId: 'item-gone-update', patch: { title: '新标题' } });
    expect(updateReplay.item).toBeNull();
    expect(updateReplay.item_id).toBe('item-gone-update');
    expect(String(event(sql, 'evt-gone-update')?.result_json)).not.toContain('新标题');

    const forWindow = store.capture({ eventId: 'evt-gone-window-capture', itemId: 'item-gone-window', rawText: '窗口后删除' });
    const windowInput = {
      eventId: 'evt-gone-window',
      windowId: 'window-gone',
      itemId: forWindow.item!.id,
      windowStart: '2026-12-02T09:00:00.000Z',
      windowEnd: '2026-12-02T11:00:00.000Z',
      reasonCode: 'manual_window',
      reasonText: '现在顺手',
    };
    store.openWindow(windowInput);
    store.deleteItem({ eventId: 'evt-gone-delete-window', itemId: forWindow.item!.id });
    const windowReplay = store.openWindow(windowInput);
    expect(windowReplay.window).toBeNull();
    expect(windowReplay.window_id).toBe('window-gone');
    expect(windowReplay.item_id).toBe('item-gone-window');
  });

  it('cancels from a stable source link, stops future windows and nudges, then deletes the link with the item', () => {
    const { store, sql } = setup();
    const captured = store.capture({
      eventId: 'evt-source-capture',
      rawText: '来自日历的事项',
      source: { type: 'calendar', id: 'cal-42', revision: 3 },
    });

    const link = sql
      .prepare('SELECT item_id, source_revision FROM source_links WHERE source_type = ? AND source_id = ?')
      .get<{ item_id: string; source_revision: number }>('calendar', 'cal-42');
    expect(link).toEqual({ item_id: captured.item!.id, source_revision: 3 });

    const opened = store.openWindow({
      eventId: 'evt-source-window',
      itemId: captured.item!.id,
      windowStart: '2026-12-02T09:00:00.000Z',
      windowEnd: '2026-12-02T11:00:00.000Z',
      reasonCode: 'manual_window',
      reasonText: '现在顺手',
    });
    const nudged = store.createNudge({
      eventId: 'evt-source-nudge',
      itemId: captured.item!.id,
      windowId: opened.window!.id,
      channel: 'push',
      title: '提醒',
      body: '正文',
      options: [{ code: 'later', label: '晚点', actionType: 'none' }],
    });

    const cancelled = store.cancelFromSource({
      eventId: 'evt-source-cancel',
      source: { type: 'calendar', id: 'cal-42' },
    });
    expect(cancelled.cancelled).toBe(true);
    expect(sql.prepare('SELECT status FROM items WHERE id = ?').get<{ status: string }>(captured.item!.id)?.status).toBe('cancelled');
    expect(sql.prepare('SELECT status FROM windows WHERE id = ?').get<{ status: string }>(opened.window!.id)?.status).toBe('cancelled');
    expect(sql.prepare('SELECT status FROM nudges WHERE id = ?').get<{ status: string }>(nudged.nudgeId)?.status).toBe('cancelled');
    expect(event(sql, 'evt-source-cancel')?.kind).toBe('item.cancelled');

    const deleted = store.deleteItem({ eventId: 'evt-source-delete', itemId: captured.item!.id });
    expect(deleted.deleted).toBe(true);
    expect(count(sql, 'source_links')).toBe(0);
  });

  it('never puts Jennifer private memory into the behavior stream or outbox', () => {
    const { store, sql } = setup();
    const secret = 'JENNIFER-PRIVATE-SENTINEL-7f3d';
    const now = new Date().toISOString();
    sql
      .prepare(
        'INSERT INTO agent_memories (id, key, memory_type, content, scope, salience, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run('mem-1', 'tone', 'preference', secret, 'global', '{"level":3}', now, now);

    const captured = store.capture({ eventId: 'evt-private-capture', rawText: '普通用户事项' });
    store.updateItem({ eventId: 'evt-private-update', itemId: captured.item!.id, patch: { title: '改个标题' } });
    store.decide({ eventId: 'evt-private-decide', itemId: captured.item!.id, decision: 'later' });

    const payloads = sql.prepare('SELECT payload FROM behavior_events').all<{ payload: string | null }>();
    for (const row of payloads) expect(row.payload ?? '').not.toContain(secret);
    const outbox = sql.prepare('SELECT payload FROM outbox').all<{ payload: string }>();
    for (const row of outbox) expect(row.payload).not.toContain(secret);
  });
});
