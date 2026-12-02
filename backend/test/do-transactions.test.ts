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
    expect(out.item.title).toBe('月底还信用卡');
    expect(out.item.category).toBe('bill');
    expect(out.item.due_at).toBe('2026-12-10T00:00:00.000Z');
    expect(count(sql, 'items')).toBe(1);

    const row = event(sql, 'evt-capture');
    expect(row?.kind).toBe('item.created');
    expect(row?.aggregate_type).toBe('item');
    expect(row?.aggregate_id).toBe(out.item.id);
    expect(row?.revision).toBe(1);
    expect(row?.cursor).toBe(1);
    expect(String(row?.payload)).toContain('月底还信用卡');
    expect(count(sql, 'outbox')).toBe(1);

    const aggregate = sql
      .prepare('SELECT revision FROM behavior_aggregates WHERE aggregate_type = ? AND aggregate_id = ?')
      .get<{ revision: number }>('item', out.item.id);
    expect(aggregate?.revision).toBe(1);
  });

  it('replays the same event ID and content without creating a second item', () => {
    const { store, sql } = setup();
    const first = store.capture({ eventId: 'evt-dup', rawText: '交水费', category: 'bill' });
    const second = store.capture({ eventId: 'evt-dup', rawText: '交水费', category: 'bill' });

    expect(second.eventId).toBe('evt-dup');
    expect(second.cursor).toBe(first.cursor);
    expect(second.revision).toBe(first.revision);
    expect(second.item.id).toBe(first.item.id);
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
        itemId: item.item.id,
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
      itemId: captured.item.id,
      patch: { title: '新标题', raw_text: '新正文' },
    });

    expect(updated.item?.title).toBe('新标题');
    expect(updated.item?.raw_text).toBe('新正文');
    const row = event(sql, 'evt-update');
    expect(row?.kind).toBe('item.updated');
    expect(row?.revision).toBe(2);
    expect(String(row?.payload)).toContain('新标题');
    expect(String(row?.payload)).not.toContain('新正文');
    expect(String(row?.payload)).not.toContain('原始正文');
  });

  it('deletes an item with a content-free tombstone that survives the row', () => {
    const { store, sql } = setup();
    const captured = store.capture({ eventId: 'evt-capture-delete', rawText: '要删除的正文', title: '删除我' });

    const deleted = store.deleteItem({ eventId: 'evt-delete', itemId: captured.item.id });
    expect(deleted.deleted).toBe(true);
    expect(count(sql, 'items')).toBe(0);

    const row = event(sql, 'evt-delete');
    expect(row?.kind).toBe('item.deleted');
    expect(row?.tombstone).toBe(1);
    expect(row?.payload).toBeNull();
    const serialized = JSON.stringify(row);
    expect(serialized).not.toContain('要删除的正文');
    expect(serialized).not.toContain('删除我');

    const replay = store.deleteItem({ eventId: 'evt-delete', itemId: captured.item.id });
    expect(replay.deleted).toBe(true);
    expect(count(sql, 'behavior_events')).toBe(2);
  });

  it('keeps terminal items terminal and does not record a second decision', () => {
    const { store, sql } = setup();
    const captured = store.capture({ eventId: 'evt-capture-terminal', rawText: '完成这件事' });

    const done = store.decide({ eventId: 'evt-done', itemId: captured.item.id, decision: 'now' });
    expect(done.status).toBe('done');
    expect(done.decisionId).toBeTruthy();

    expect(() => store.decide({ eventId: 'evt-later-after-done', itemId: captured.item.id, decision: 'later' })).toThrow(
      ConflictError,
    );
    expect(count(sql, 'decisions')).toBe(1);
    expect(sql.prepare('SELECT status, closed_at FROM items WHERE id = ?').get<{ status: string; closed_at: string | null }>(captured.item.id)).toEqual(
      expect.objectContaining({ status: 'done', closed_at: expect.any(String) }),
    );
  });

  it('writes window, nudge, decision, feedback and delivery events with monotonic cursors', () => {
    const { store, sql } = setup();
    const captured = store.capture({ eventId: 'evt-flow-capture', rawText: '走完整条流程' });

    const opened = store.openWindow({
      eventId: 'evt-window',
      itemId: captured.item.id,
      windowStart: '2026-12-02T09:00:00.000Z',
      windowEnd: '2026-12-02T11:00:00.000Z',
      fitScore: 0.9,
      reasonCode: 'manual_window',
      reasonText: '现在顺手',
    });
    expect(opened.window.status).toBe('served');

    const nudged = store.createNudge({
      eventId: 'evt-nudge',
      itemId: captured.item.id,
      windowId: opened.window.id,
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
      itemId: captured.item.id,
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
    expect(link).toEqual({ item_id: captured.item.id, source_revision: 3 });

    const opened = store.openWindow({
      eventId: 'evt-source-window',
      itemId: captured.item.id,
      windowStart: '2026-12-02T09:00:00.000Z',
      windowEnd: '2026-12-02T11:00:00.000Z',
      reasonCode: 'manual_window',
      reasonText: '现在顺手',
    });
    const nudged = store.createNudge({
      eventId: 'evt-source-nudge',
      itemId: captured.item.id,
      windowId: opened.window.id,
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
    expect(sql.prepare('SELECT status FROM items WHERE id = ?').get<{ status: string }>(captured.item.id)?.status).toBe('cancelled');
    expect(sql.prepare('SELECT status FROM windows WHERE id = ?').get<{ status: string }>(opened.window.id)?.status).toBe('cancelled');
    expect(sql.prepare('SELECT status FROM nudges WHERE id = ?').get<{ status: string }>(nudged.nudgeId)?.status).toBe('cancelled');
    expect(event(sql, 'evt-source-cancel')?.kind).toBe('item.cancelled');

    const deleted = store.deleteItem({ eventId: 'evt-source-delete', itemId: captured.item.id });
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
    store.updateItem({ eventId: 'evt-private-update', itemId: captured.item.id, patch: { title: '改个标题' } });
    store.decide({ eventId: 'evt-private-decide', itemId: captured.item.id, decision: 'later' });

    const payloads = sql.prepare('SELECT payload FROM behavior_events').all<{ payload: string | null }>();
    for (const row of payloads) expect(row.payload ?? '').not.toContain(secret);
    const outbox = sql.prepare('SELECT payload FROM outbox').all<{ payload: string }>();
    for (const row of outbox) expect(row.payload).not.toContain(secret);
  });
});
