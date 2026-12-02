// Task 8：账号删除消费者（pending_deletions）。
// 使用真实 UserStore + 真实 migration 后的 D1 SQLite + 内存 R2 门面，
// 验证 barrier 期间上传被拒绝、DO/D1/R2 清空、回执 complete、pending 删除与失败重试。
import { afterEach, describe, expect, it } from 'vitest';
import type { Env } from '../../src/config';
import { countObjectIndexes } from '../../src/meta/d1';
import { consumePendingDeletions } from '../../src/services/deletion-consumer';
import { recordDeletion } from '../../src/lib/causally';
import { dumpIsEmpty } from '../../src/do/dump';
import { putAttachment } from '../../src/storage/r2';
import { createLocalHubBinding } from '../helpers/local-hub';
import { FailingDeleteBucket, GatedBucket, MemoryBucket } from '../helpers/memory-r2';
import { openMigratedD1 } from '../helpers/sqlite-d1';

const SUB = 'user-task8-purge';

let closers: (() => void)[] = [];
afterEach(() => {
  for (const close of closers) close();
  closers = [];
});

function count(sqlite: ReturnType<typeof openMigratedD1>['sqlite'], table: string): number {
  return Number((sqlite.prepare(`SELECT count(*) AS c FROM ${table}`).get() as { c: number }).c);
}

function seedPending(
  sqlite: ReturnType<typeof openMigratedD1>['sqlite'],
  subHashValue: string,
  sub = SUB,
  kind = 'account_purged',
  now = Date.now(),
): void {
  sqlite.prepare('INSERT OR IGNORE INTO deleted_subs (sub_hash, deleted_at) VALUES (?, ?)').run(subHashValue, now);
  sqlite
    .prepare(
      "INSERT INTO pending_deletions (sub_hash, sub, jti, state, created_at) VALUES (?, ?, 'task8-jti', 'pending', ?)",
    )
    .run(subHashValue, sub, now);
  sqlite
    .prepare(
      "INSERT OR IGNORE INTO deletion_receipts (sub_hash, deleted_at, kind, version, state) VALUES (?, ?, ?, 1, 'scheduled')",
    )
    .run(subHashValue, now, kind);
}

describe('account-purged 回执重放', () => {
  it('真实 D1 SQL：已 complete 的 account_purged 重放不降级、不刷新首次时间', async () => {
    const { sqlite, d1 } = openMigratedD1();
    closers.push(() => sqlite.close());
    const db = d1 as unknown as Parameters<typeof recordDeletion>[0];
    await recordDeletion(db, SUB, 'first', { receiptKind: 'account_purged', receiptVersion: 1 });
    const { subHash } = await import('../../src/lib/causally');
    const hash = await subHash(SUB);
    sqlite.prepare("UPDATE deletion_receipts SET state = 'complete', deleted_at = 123 WHERE sub_hash = ?").run(hash);

    await recordDeletion(db, SUB, 'replay', { receiptKind: 'account_purged', receiptVersion: 1 });
    const row = sqlite
      .prepare('SELECT state, deleted_at, kind FROM deletion_receipts WHERE sub_hash = ?')
      .get(hash) as { state: string; deleted_at: number; kind: string };
    expect(row).toEqual({ state: 'complete', deleted_at: 123, kind: 'account_purged' });
  });
});

describe('账号删除消费者', () => {
  it('清空 DO/D1/R2，回执 complete，pending 删除，barrier 清除，墓碑保留', async () => {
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
    const captured = await hub.capture({ rawText: 'DELETE-SENTINEL-item', title: 'DELETE-SENTINEL-title' });
    await hub.writeProfile({ nickname: 'DELETE-SENTINEL-profile', timezone: 'UTC' });
    await putAttachment(env, SUB, { content: new TextEncoder().encode('DELETE-SENTINEL-attachment') });
    const { subHash } = await import('../../src/lib/causally');
    const hash = await subHash(SUB);
    sqlite
      .prepare("INSERT INTO usage_log (sub_hash, event_id, kind, quantity, created_at) VALUES (?, 'usage-g6', 'capture', 1, ?)")
      .run(hash, Date.now());
    seedPending(sqlite, hash, SUB);

    const out = await consumePendingDeletions(env);
    expect(out).toMatchObject({ consumed: 1, failed: 0 });
    expect(await hub.getItem(captured.item!.id)).toBeNull();
    expect(dumpIsEmpty(await hub.exportDump())).toBe(true);
    expect(await countObjectIndexes(d1 as unknown as Parameters<typeof countObjectIndexes>[0], SUB)).toBe(0);
    expect(bucket.objects.size).toBe(0);
    expect(count(sqlite, 'pending_deletions')).toBe(0);
    expect(count(sqlite, 'account_deletion_barriers')).toBe(0);
    expect(count(sqlite, 'deleted_subs')).toBe(1);
    expect(count(sqlite, 'usage_log')).toBe(0);
    const account = sqlite.prepare('SELECT status FROM accounts WHERE sub_hash = ?').get(hash) as { status: string };
    expect(account.status).toBe('deleted');
    const receipt = sqlite
      .prepare('SELECT state, deleted_at FROM deletion_receipts WHERE sub_hash = ?')
      .get(hash) as { state: string; deleted_at: number };
    expect(receipt.state).toBe('complete');

    // 事件重放会重建 pending；再次消费幂等，且保留第一次 account_purged 时间。
    seedPending(sqlite, hash, SUB, 'account_purged', Date.now() + 1000);
    const replay = await consumePendingDeletions(env);
    expect(replay).toMatchObject({ consumed: 1, failed: 0 });
    const after = sqlite
      .prepare('SELECT state, deleted_at FROM deletion_receipts WHERE sub_hash = ?')
      .get(hash) as { state: string; deleted_at: number };
    expect(after).toEqual({ state: 'complete', deleted_at: receipt.deleted_at });
  });

  it('R2 失败时保留 pending 与 scheduled，barrier 仍存在', async () => {
    const { sqlite, d1 } = openMigratedD1();
    const bucket = new FailingDeleteBucket();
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
    await binding.hubFor(SUB).capture({ rawText: '失败清理' });
    await putAttachment(env, SUB, { content: new Uint8Array([1, 2, 3]) });
    const { subHash } = await import('../../src/lib/causally');
    const hash = await subHash(SUB);
    seedPending(sqlite, hash, SUB);

    const out = await consumePendingDeletions(env);
    expect(out).toMatchObject({ consumed: 0, failed: 1 });
    const pending = sqlite
      .prepare('SELECT state FROM pending_deletions WHERE sub_hash = ?')
      .get(hash) as { state: string };
    expect(pending.state).toBe('failed');
    const receipt = sqlite
      .prepare('SELECT state FROM deletion_receipts WHERE sub_hash = ?')
      .get(hash) as { state: string };
    expect(receipt.state).toBe('scheduled');
    expect(count(sqlite, 'account_deletion_barriers')).toBe(1);
  });

  it('清理期间 barrier 存在，上传被拒绝；完成后 barrier 清除', async () => {
    const { sqlite, d1 } = openMigratedD1();
    const bucket = new GatedBucket();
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
    await binding.hubFor(SUB).capture({ rawText: '并发删除' });
    await putAttachment(env, SUB, { content: new Uint8Array([7]) });
    const { subHash } = await import('../../src/lib/causally');
    const hash = await subHash(SUB);
    seedPending(sqlite, hash, SUB);

    const running = consumePendingDeletions(env);
    await bucket.deleteStarted;
    await expect(putAttachment(env, SUB, { content: new Uint8Array([8]) })).rejects.toMatchObject({
      code: 'account_deleting',
    });
    bucket.release();
    const out = await running;
    expect(out).toMatchObject({ consumed: 1, failed: 0 });
    expect(count(sqlite, 'account_deletion_barriers')).toBe(0);
  });
});
