// Task 8：DO 备份/恢复、D1 对象索引与 R2 清单。
// 恢复必须保留 revisions/cursors 与 meta（handoff 绑定/用户编辑/墓碑），
// 旧备份不能把隐私删除过的正文复活；R2 只恢复仍存活索引行。
import { afterEach, describe, expect, it } from 'vitest';
import { UserStore } from '../../src/store/user-store';
import { openNodeStorage } from '../helpers/node-storage';
import { openMigratedD1 } from '../helpers/sqlite-d1';
import { MemoryBucket } from '../helpers/memory-r2';
import { deleteIndexes } from '../../src/meta/d1';
import { exportAccount, objectKeyFor, putAttachment, restoreAccountObject } from '../../src/storage/r2';

const SUB = 'user-task8-restore';
const TITLE = 'RESTORE-TITLE-SENTINEL-9a1';

let closers: (() => void)[] = [];
afterEach(() => {
  for (const close of closers) close();
  closers = [];
});

function freshStore() {
  const opened = openNodeStorage();
  closers.push(() => opened.db.close());
  return { db: opened.db, store: new UserStore(opened.storage) };
}

describe('DO 备份恢复', () => {
  it('导出/导入保留事项、profile、handoff 绑定、revision 与 cursor', () => {
    const a = freshStore();
    const captured = a.store.capture({ eventId: 'evt-restore-capture', rawText: TITLE, title: TITLE });
    a.store.updateItem({ eventId: 'evt-restore-update', itemId: captured.item!.id, patch: { category: 'chore' } });
    a.store.createNudge({
      eventId: 'evt-restore-nudge',
      itemId: captured.item!.id,
      channel: 'push',
      title: '提醒',
      body: '正文',
      options: [{ code: 'later', label: '晚点', actionType: 'none' }],
    });
    a.store.writeProfile({ nickname: '备份用户', timezone: 'Asia/Shanghai' });
    a.store.upsertMemory({ key: 'tone', content: '简短' });
    const handoff = a.store.handoff({
      idempotencyKey: 'evt-restore-handoff',
      sourceProduct: 'sayit',
      sourceItemId: 'record-restore',
      sourceRevision: 3,
      derived: { title: TITLE, dueAt: '2026-12-20T00:00:00.000Z', category: 'life' },
    });

    const beforeEvents = a.store.listBehaviorEvents({ after: 0, limit: 100 });
    const dump = a.store.exportDump();
    expect(dump.tables.meta.length).toBeGreaterThan(0);

    const b = freshStore();
    const result = b.store.importDump(dump);
    expect(result.rows).toBeGreaterThan(0);
    expect(b.store.getItem(captured.item!.id)?.title).toBe(TITLE);
    expect(b.store.readProfile()).toMatchObject({ nickname: '备份用户', timezone: 'Asia/Shanghai' });
    expect(b.store.listMemories({ key: 'tone' })).toHaveLength(1);
    expect(b.store.handoffReceipt('sayit', 'record-restore')).toMatchObject({
      source_product: 'sayit',
      source_item_id: 'record-restore',
      source_revision: 3,
      state: 'parked',
      item_id: handoff.item_id,
    });

    const afterEvents = b.store.listBehaviorEvents({ after: 0, limit: 100 });
    expect(afterEvents.head_cursor).toBe(beforeEvents.head_cursor);
    expect(afterEvents.oldest_cursor).toBe(beforeEvents.oldest_cursor);
    expect(afterEvents.events.map((e) => [e.event_id, e.cursor, e.revision])).toEqual(
      beforeEvents.events.map((e) => [e.event_id, e.cursor, e.revision]),
    );
    expect(b.store.behaviorSnapshot().generation).toBe(a.store.behaviorSnapshot().generation);
  });

  it('隐私删除后的导出不含正文；旧备份导入不会复活已删除事项', () => {
    const a = freshStore();
    const created = a.store.handoff({
      idempotencyKey: 'evt-restore-h1',
      sourceProduct: 'sayit',
      sourceItemId: 'record-privacy',
      sourceRevision: 1,
      derived: { title: TITLE, dueAt: null, category: 'life' },
    });
    const oldDump = a.store.exportDump();
    expect(JSON.stringify(oldDump)).toContain(TITLE);

    a.store.privacyDeleteHandoff({
      idempotencyKey: 'evt-restore-delete',
      sourceProduct: 'sayit',
      sourceItemId: 'record-privacy',
      sourceRevision: 1,
    });
    const afterDelete = a.store.exportDump();
    expect(JSON.stringify(afterDelete)).not.toContain(TITLE);
    expect(a.store.getItem(created.item_id)).toBeNull();

    // 同一 DO 已存在墓碑：导入旧备份也不能把 item 写回来。
    a.store.importDump(oldDump);
    expect(a.store.getItem(created.item_id)).toBeNull();
    expect(JSON.stringify(a.store.exportDump())).not.toContain(TITLE);
    expect(a.store.handoffReceipt('sayit', 'record-privacy')).toMatchObject({ state: 'deleted', tombstone: true });

    // 干净 DO 导入删除后的备份：没有事项，只有墓碑。
    const b = freshStore();
    b.store.importDump(afterDelete);
    expect(b.store.getItem(created.item_id)).toBeNull();
    expect(b.store.handoffReceipt('sayit', 'record-privacy')).toMatchObject({ state: 'deleted', tombstone: true });
  });
});

describe('R2 清单恢复', () => {
  it('只恢复仍存活且哈希匹配的索引对象；软删索引不再恢复', async () => {
    const { d1 } = openMigratedD1();
    const bucket = new MemoryBucket();
    const env = { DB: d1 as unknown as D1Database, JELLIT_OBJECTS: bucket as unknown as R2Bucket };
    const content = new TextEncoder().encode('ATTACHMENT-BODY-SENTINEL-task8');
    const stored = await putAttachment(env, SUB, { content, contentType: 'text/plain' });

    const manifest = await exportAccount(env, SUB);
    expect(manifest.objects.map((row) => row.key)).toEqual([stored.key]);
    expect(JSON.stringify(manifest)).not.toContain('ATTACHMENT-BODY-SENTINEL-task8');

    bucket.objects.delete(stored.key);
    const live = await restoreAccountObject(env, SUB, stored.key, content, 'text/plain');
    expect(live).toEqual({ restored: true, key: stored.key });
    expect(bucket.objects.has(stored.key)).toBe(true);

    await deleteIndexes(d1 as unknown as Parameters<typeof deleteIndexes>[0], SUB);
    bucket.objects.delete(stored.key);
    const deleted = await restoreAccountObject(env, SUB, stored.key, content, 'text/plain');
    expect(deleted).toEqual({ restored: false, key: stored.key });
    expect(bucket.objects.has(stored.key)).toBe(false);

    const key = await objectKeyFor(SUB, 'attachments', 'other');
    const missing = await restoreAccountObject(env, SUB, key, content, 'text/plain');
    expect(missing).toEqual({ restored: false, key });
  });
});
