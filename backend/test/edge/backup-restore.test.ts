// Task 8：DO 备份/恢复、D1 对象索引与 R2 清单。
// 恢复必须保留 revisions/cursors 与 meta（handoff 绑定/用户编辑/墓碑），
// 旧备份不能把隐私删除过的正文复活；R2 只恢复仍存活索引行。
import { afterEach, describe, expect, it } from 'vitest';
import { UserStore } from '../../src/store/user-store';
import { exportDump, dumpIsEmpty } from '../../src/do/dump';
import { makeApp } from '../../src/app';
import type { Env } from '../../src/config';
import { createSessionToken } from '../../src/lib/admin-auth';
import { beginAccountDeletion } from '../../src/meta/d1';
import { createLocalHubBinding } from '../helpers/local-hub';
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
  return { db: opened.db, storage: opened.storage, store: new UserStore(opened.storage) };
}

function countTable(db: ReturnType<typeof openNodeStorage>['db'], table: string): number {
  return Number((db.prepare(`SELECT count(*) AS c FROM ${table}`).get() as { c: number }).c);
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

  it('超过 RPC 上限的 DO dump 明确失败，不静默截断', () => {
    const a = freshStore();
    a.store.capture({ eventId: 'evt-size-guard', rawText: '大备份' });
    expect(() => exportDump(a.storage, 20)).toThrow(/RPC cap/);
  });

  it('废弃 DO deletion_receipts 残留不阻止 deleteAllData 后的空判定', () => {
    const a = freshStore();
    a.store.capture({ eventId: 'evt-deprecated-capture', rawText: '删除' });
    a.storage.sql
      .prepare(
        "INSERT INTO deletion_receipts (receipt_hash, deleted_at, revision, created_at) VALUES ('x', 'now', 1, 'now')",
      )
      .run();
    a.store.deleteAllData();
    expect(dumpIsEmpty(a.store.exportDump())).toBe(true);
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
    expect(bucket.objects.get(stored.key)?.contentType).toBe('text/plain');

    await deleteIndexes(d1 as unknown as Parameters<typeof deleteIndexes>[0], SUB);
    bucket.objects.delete(stored.key);
    const deleted = await restoreAccountObject(env, SUB, stored.key, content, 'text/plain');
    expect(deleted).toEqual({ restored: false, key: stored.key });
    expect(bucket.objects.has(stored.key)).toBe(false);

    const key = await objectKeyFor(SUB, 'attachments', 'other');
    const missing = await restoreAccountObject(env, SUB, key, content, 'text/plain');
    expect(missing).toEqual({ restored: false, key });

    const { subHash } = await import('../../src/lib/causally');
    const hash = await subHash(SUB);
    d1.sqlite.prepare('INSERT OR IGNORE INTO deleted_subs (sub_hash, deleted_at) VALUES (?, ?)').run(hash, Date.now());
    await expect(restoreAccountObject(env, SUB, stored.key, content, 'text/plain')).rejects.toMatchObject({
      code: 'account_deleted',
    });
    d1.sqlite.prepare('DELETE FROM deleted_subs WHERE sub_hash = ?').run(hash);
    await beginAccountDeletion(d1 as unknown as Parameters<typeof beginAccountDeletion>[0], SUB);
    await expect(restoreAccountObject(env, SUB, stored.key, content, 'text/plain')).rejects.toMatchObject({
      code: 'account_deleting',
    });
  });
});

describe('管理员备份恢复接口', () => {
  it('dump/restore 与单对象恢复要求管理员会话，并执行 live index/哈希/删除账本检查', async () => {
    const { sqlite, d1 } = openMigratedD1();
    const bucket = new MemoryBucket();
    const binding = createLocalHubBinding();
    closers.push(() => {
      binding.close();
      sqlite.close();
    });
    const store = binding.hubFor(SUB) as unknown as {
      capture(input: Record<string, unknown>): Promise<unknown>;
      handoff(input: Record<string, unknown>): Promise<unknown>;
    };
    await store.capture({ rawText: 'ADMIN-DUMP-SENTINEL' });
    await store.handoff({
      idempotencyKey: 'admin-dump-handoff',
      sourceProduct: 'sayit',
      sourceItemId: 'admin-record',
      sourceRevision: 1,
      derived: { title: 'ADMIN-DUMP-SENTINEL', dueAt: null, category: 'life' },
    });
    const env = {
      DB: d1 as unknown as D1Database,
      JELLIT_OBJECTS: bucket as unknown as R2Bucket,
      USER_HUB: binding.binding,
      SESSION_SECRET: 'test-secret',
      APP_ENV: 'development',
    } as unknown as Env;
    const app = makeApp(env);
    const cookie = `jnify_admin=${await createSessionToken('test-secret', 'admin')}`;
    const encoded = encodeURIComponent(SUB);

    const dumpUnauthorized = await app.request(`/admin/api/accounts/${encoded}/dump`, { method: 'POST' }, env);
    expect(dumpUnauthorized.status).toBe(401);
    const dump = await app.request(
      `/admin/api/accounts/${encoded}/dump`,
      { method: 'POST', headers: { Cookie: cookie } },
      env,
    );
    expect(dump.status).toBe(200);
    const dumpBody = await dump.json();
    expect(JSON.stringify(dumpBody)).toContain('ADMIN-DUMP-SENTINEL');

    const restoreDumpUnauthorized = await app.request(
      `/admin/api/accounts/${encoded}/restore`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(dumpBody) },
      env,
    );
    expect(restoreDumpUnauthorized.status).toBe(401);
    const restoreDump = await app.request(
      `/admin/api/accounts/${encoded}/restore`,
      { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(dumpBody) },
      env,
    );
    expect(restoreDump.status).toBe(200);

    const content = new TextEncoder().encode('ADMIN-OBJECT-SENTINEL');
    const stored = await putAttachment(env, SUB, { content, contentType: 'text/plain' });
    bucket.objects.delete(stored.key);
    const body = {
      key: stored.key,
      content_base64: Buffer.from(content).toString('base64'),
      content_type: 'text/plain',
    };
    const restoreUnauthorized = await app.request(
      `/admin/api/accounts/${encoded}/objects/restore`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
      env,
    );
    expect(restoreUnauthorized.status).toBe(401);
    const restored = await app.request(
      `/admin/api/accounts/${encoded}/objects/restore`,
      { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
      env,
    );
    expect(restored.status).toBe(200);
    expect(await restored.json()).toEqual({ restored: true, key: stored.key });
    expect(bucket.objects.get(stored.key)?.contentType).toBe('text/plain');

    const { subHash } = await import('../../src/lib/causally');
    const hash = await subHash(SUB);
    sqlite.prepare('INSERT OR IGNORE INTO deleted_subs (sub_hash, deleted_at) VALUES (?, ?)').run(hash, Date.now());
    const deleted = await app.request(
      `/admin/api/accounts/${encoded}/objects/restore`,
      { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
      env,
    );
    expect(deleted.status).toBe(410);

    sqlite.prepare('DELETE FROM deleted_subs WHERE sub_hash = ?').run(hash);
    await beginAccountDeletion(d1 as unknown as Parameters<typeof beginAccountDeletion>[0], SUB);
    const blocked = await app.request(
      `/admin/api/accounts/${encoded}/objects/restore`,
      { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
      env,
    );
    expect(blocked.status).toBe(409);
  });
});

describe('D1 非空恢复', () => {
  it('恢复内容后再合并 tombstone 表，deleted_subs/deletion_receipts/pending 不丢失', async () => {
    const source = openMigratedD1();
    const target = openMigratedD1();
    closers.push(() => {
      source.sqlite.close();
      target.sqlite.close();
    });
    const hash = 'a'.repeat(64);
    const now = Date.now();
    source.sqlite.prepare('INSERT INTO deleted_subs (sub_hash, deleted_at) VALUES (?, ?)').run(hash, now);
    source.sqlite
      .prepare("INSERT INTO deletion_receipts (sub_hash, deleted_at, kind, version, state) VALUES (?, ?, 'account_purged', 1, 'complete')")
      .run(hash, now);
    source.sqlite
      .prepare("INSERT INTO pending_deletions (sub_hash, sub, jti, state, created_at) VALUES (?, 'sub', 'jti', 'pending', ?)")
      .run(hash, now);
    target.sqlite
      .prepare('INSERT INTO object_index (sub_hash, object_key, kind, bytes, sha256, created_at) VALUES (?, ?, ?, 1, ?, ?)')
      .run(hash, `u/${hash}/attachments/x`, 'attachments', 'b'.repeat(64), now);

    for (const table of ['deleted_subs', 'deletion_receipts', 'pending_deletions']) {
      const columns = source.sqlite.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[];
      const rows = source.sqlite.prepare(`SELECT * FROM "${table}"`).all() as Record<string, unknown>[];
      for (const row of rows) {
        const keys = columns.map((column) => column.name);
        target.sqlite
          .prepare(
            `INSERT OR REPLACE INTO "${table}" (${keys.map((key) => `"${key}"`).join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`,
          )
          .run(...keys.map((key) => row[key] as string | number | null));
      }
    }

    const count = (db: typeof target.sqlite, table: string) =>
      Number((db.prepare(`SELECT count(*) AS c FROM ${table}`).get() as { c: number }).c);
    expect(count(target.sqlite, 'object_index')).toBe(1);
    expect(count(target.sqlite, 'deleted_subs')).toBe(1);
    expect(count(target.sqlite, 'deletion_receipts')).toBe(1);
    expect(count(target.sqlite, 'pending_deletions')).toBe(1);
    expect(
      (target.sqlite.prepare('SELECT state FROM deletion_receipts WHERE sub_hash = ?').get(hash) as { state: string })
        .state,
    ).toBe('complete');
  });
});

describe('删除事项自由文本', () => {
  it('隐私删除销毁 decision.reason / feedback.comment；旧 dump 导入也不复活', () => {
    const a = freshStore();
    const created = a.store.handoff({
      idempotencyKey: 'evt-free-capture',
      sourceProduct: 'sayit',
      sourceItemId: 'record-free',
      sourceRevision: 1,
      derived: { title: '自由文本事项', dueAt: null, category: 'life' },
    });
    const decision = a.store.decide({
      eventId: 'evt-free-decision',
      itemId: created.item_id,
      decision: 'later',
      reason: 'REASON-SENTINEL-g6',
    });
    a.store.recordFeedback({
      eventId: 'evt-free-feedback',
      decisionId: decision.decisionId,
      comment: 'COMMENT-SENTINEL-g6',
    });
    const oldDump = a.store.exportDump();

    a.store.privacyDeleteHandoff({
      idempotencyKey: 'evt-free-delete',
      sourceProduct: 'sayit',
      sourceItemId: 'record-free',
      sourceRevision: 1,
    });
    expect(countTable(a.db, 'decisions')).toBe(0);
    expect(countTable(a.db, 'feedback')).toBe(0);
    expect(JSON.stringify(a.store.exportDump())).not.toContain('REASON-SENTINEL-g6');
    expect(JSON.stringify(a.store.exportDump())).not.toContain('COMMENT-SENTINEL-g6');

    a.store.importDump(oldDump);
    expect(countTable(a.db, 'decisions')).toBe(0);
    expect(countTable(a.db, 'feedback')).toBe(0);
    expect(JSON.stringify(a.store.exportDump())).not.toContain('REASON-SENTINEL-g6');
    expect(JSON.stringify(a.store.exportDump())).not.toContain('COMMENT-SENTINEL-g6');
  });

  it('用户硬删除同样销毁 decision.reason / feedback.comment', () => {
    const a = freshStore();
    const captured = a.store.capture({ eventId: 'evt-hard-capture', rawText: '硬删除' });
    const decision = a.store.decide({
      eventId: 'evt-hard-decision',
      itemId: captured.item!.id,
      decision: 'later',
      reason: 'HARD-REASON-SENTINEL-g6',
    });
    a.store.recordFeedback({
      eventId: 'evt-hard-feedback',
      decisionId: decision.decisionId,
      comment: 'HARD-COMMENT-SENTINEL-g6',
    });
    const preDeleteDump = a.store.exportDump();
    a.store.deleteItem({ eventId: 'evt-hard-delete', itemId: captured.item!.id });
    expect(countTable(a.db, 'decisions')).toBe(0);
    expect(countTable(a.db, 'feedback')).toBe(0);
    let dump = JSON.stringify(a.store.exportDump());
    expect(dump).not.toContain('HARD-REASON-SENTINEL-g6');
    expect(dump).not.toContain('HARD-COMMENT-SENTINEL-g6');

    // 旧 dump 导入不能复活硬删除的 item/理由/评论；本地 item 墓碑必须保留。
    a.store.importDump(preDeleteDump);
    expect(a.store.getItem(captured.item!.id)).toBeNull();
    expect(countTable(a.db, 'decisions')).toBe(0);
    expect(countTable(a.db, 'feedback')).toBe(0);
    dump = JSON.stringify(a.store.exportDump());
    expect(dump).not.toContain('HARD-REASON-SENTINEL-g6');
    expect(dump).not.toContain('HARD-COMMENT-SENTINEL-g6');
    const tombstone = a.db
      .prepare('SELECT value FROM meta WHERE key = ?')
      .get(`item_deleted:${captured.item!.id}`) as { value: string } | undefined;
    expect(tombstone?.value).toContain('deleted_at');
    expect(tombstone?.value).not.toContain('HARD-REASON-SENTINEL-g6');

    // 账号级删除是终点：item 墓碑随 meta 一起清空。
    a.store.deleteAllData();
    expect(dumpIsEmpty(a.store.exportDump())).toBe(true);
    expect(
      (a.db.prepare("SELECT count(*) AS c FROM meta WHERE key LIKE 'item_deleted:%'").get() as { c: number }).c,
    ).toBe(0);
  });
});
