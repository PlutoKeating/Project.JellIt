// Task 8：无泄漏验收。
// 用户正文只允许留在每用户 DO；D1/对象清单/日志不得出现正文。
// 账号删除后 DO 转储也不能再含正文；隐私删除后的导出不得含被擦除文本。
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../../src/config';
import { consumePendingDeletions } from '../../src/services/deletion-consumer';
import { exportAccount, putAttachment } from '../../src/storage/r2';
import { createLocalHubBinding } from '../helpers/local-hub';
import { MemoryBucket } from '../helpers/memory-r2';
import { openMigratedD1 } from '../helpers/sqlite-d1';

const SUB = 'user-task8-no-leak';
const ITEM = 'ITEM-TEXT-SENTINEL-8f1c';
const ATTACHMENT = 'ATTACHMENT-BODY-SENTINEL-8f1c';
const PROFILE = 'PROFILE-SENTINEL-8f1c';
const HANDOFF = 'HANDOFF-TITLE-SENTINEL-8f1c';
const REASON = 'DECISION-REASON-SENTINEL-8f1c';
const COMMENT = 'FEEDBACK-COMMENT-SENTINEL-8f1c';
const SENTINELS = [ITEM, ATTACHMENT, PROFILE, HANDOFF, REASON, COMMENT];

let closers: (() => void)[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const close of closers) close();
  closers = [];
});

function count(sqlite: ReturnType<typeof openMigratedD1>['sqlite'], table: string): number {
  return Number((sqlite.prepare(`SELECT count(*) AS c FROM ${table}`).get() as { c: number }).c);
}

describe('无泄漏验收', () => {
  it('D1 行、R2 清单、日志与删除后的 DO 转储不含正文', async () => {
    const { sqlite, d1 } = openMigratedD1();
    const bucket = new MemoryBucket();
    const binding = createLocalHubBinding();
    closers.push(() => {
      binding.close();
      sqlite.close();
    });
    const env = {
      DB: d1 as unknown as D1Database,
      JELLIT_OBJECTS: bucket as unknown as R2Bucket,
      USER_HUB: binding.binding,
    } as unknown as Env;
    const hub = binding.hubFor(SUB);

    const captured = await hub.capture({ rawText: ITEM, title: ITEM });
    const decision = await hub.decide({
      eventId: 'evt-no-leak-decision',
      itemId: captured.item!.id,
      decision: 'later',
      reason: REASON,
    });
    await hub.recordFeedback({
      eventId: 'evt-no-leak-feedback',
      decisionId: decision.decisionId,
      comment: COMMENT,
    });
    await hub.writeProfile({ nickname: PROFILE, timezone: 'Asia/Shanghai' });
    await hub.handoff({
      idempotencyKey: 'evt-no-leak-handoff',
      sourceProduct: 'sayit',
      sourceItemId: 'record-no-leak',
      sourceRevision: 1,
      derived: { title: HANDOFF, dueAt: null, category: 'life' },
    });
    await putAttachment(env, SUB, { content: new TextEncoder().encode(ATTACHMENT), contentType: 'text/plain' });

    const consoleArgs: unknown[][] = [];
    for (const method of ['log', 'info', 'warn', 'error'] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        consoleArgs.push(args);
      });
    }

    const manifest = await exportAccount(env, SUB);
    expect(JSON.stringify(manifest)).not.toContain(ATTACHMENT);
    expect(JSON.stringify(manifest)).not.toContain(ITEM);
    expect(manifest.objects).toHaveLength(1);

    const tables = (
      sqlite
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
        .all() as { name: string }[]
    ).map((row) => row.name);
    for (const table of tables) {
      const rows = JSON.stringify(sqlite.prepare(`SELECT * FROM "${table}"`).all());
      for (const sentinel of SENTINELS) expect(rows).not.toContain(sentinel);
    }

    const { subHash } = await import('../../src/lib/causally');
    const hash = await subHash(SUB);
    const now = Date.now();
    sqlite.prepare('INSERT OR IGNORE INTO deleted_subs (sub_hash, deleted_at) VALUES (?, ?)').run(hash, now);
    sqlite
      .prepare("INSERT INTO pending_deletions (sub_hash, sub, jti, state, created_at) VALUES (?, ?, 'no-leak', 'pending', ?)")
      .run(hash, SUB, now);
    sqlite
      .prepare("INSERT INTO deletion_receipts (sub_hash, deleted_at, kind, version, state) VALUES (?, ?, 'account_purged', 1, 'scheduled')")
      .run(hash, now);

    const out = await consumePendingDeletions(env);
    expect(out).toMatchObject({ consumed: 1, failed: 0 });
    expect(await hub.getItem(captured.item!.id)).toBeNull();
    expect(JSON.stringify(await hub.exportDump())).not.toContain(ITEM);
    expect(JSON.stringify(await hub.exportDump())).not.toContain(PROFILE);
    expect(JSON.stringify(await hub.exportDump())).not.toContain(HANDOFF);
    expect(JSON.stringify(await hub.exportDump())).not.toContain(REASON);
    expect(JSON.stringify(await hub.exportDump())).not.toContain(COMMENT);
    expect(count(sqlite, 'object_index')).toBe(0);
    expect(bucket.objects.size).toBe(0);

    for (const args of consoleArgs) {
      const text = JSON.stringify(args);
      for (const sentinel of SENTINELS) expect(text).not.toContain(sentinel);
    }
  });

  it('隐私删除后导出不含被擦除正文', async () => {
    const { sqlite } = openMigratedD1();
    const binding = createLocalHubBinding();
    closers.push(() => {
      binding.close();
      sqlite.close();
    });
    const hub = binding.hubFor(SUB);
    await hub.handoff({
      idempotencyKey: 'evt-no-leak-delete-create',
      sourceProduct: 'sayit',
      sourceItemId: 'record-erased',
      sourceRevision: 1,
      derived: { title: HANDOFF, dueAt: null, category: 'life' },
    });
    await hub.privacyDeleteHandoff({
      idempotencyKey: 'evt-no-leak-delete',
      sourceProduct: 'sayit',
      sourceItemId: 'record-erased',
      sourceRevision: 1,
    });
    expect(JSON.stringify(await hub.exportDump())).not.toContain(HANDOFF);
    expect((await hub.handoffReceipt('sayit', 'record-erased'))?.state).toBe('deleted');
  });
});

it('硬删除后旧 dump 不复活 reason/comment', async () => {
  const { sqlite } = openMigratedD1();
  const binding = createLocalHubBinding();
  closers.push(() => {
    binding.close();
    sqlite.close();
  });
  const hub = binding.hubFor(SUB);
  const captured = await hub.capture({ rawText: 'HARD-NOLEAK-ITEM', title: 'HARD-NOLEAK-ITEM' });
  const decision = await hub.decide({
    eventId: 'evt-hard-noleak-decision',
    itemId: captured.item!.id,
    decision: 'later',
    reason: REASON,
  });
  await hub.recordFeedback({ eventId: 'evt-hard-noleak-feedback', decisionId: decision.decisionId, comment: COMMENT });
  const preDeleteDump = await hub.exportDump();
  await hub.deleteItem({ eventId: 'evt-hard-noleak-delete', itemId: captured.item!.id });
  await hub.importDump(preDeleteDump);
  expect(await hub.getItem(captured.item!.id)).toBeNull();
  const dump = JSON.stringify(await hub.exportDump());
  expect(dump).not.toContain(REASON);
  expect(dump).not.toContain(COMMENT);
});
