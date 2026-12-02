// 账号删除消费者（Task 8）。
// 顺序：写/确认 barrier → 清 DO 全部领域表 → D1 索引 → R2 对象（按 object_index 枚举，
// 重复到键集稳定）→ 校验 DO 为空 → 回执 state=complete → 清理 matching token 的 barrier
// → 删除 pending 行。barrier 在 complete 之前不会被清除，所以清理期间上传持续被拒绝。
import type { Env } from '../config';
import { dumpIsEmpty } from '../do/dump';
import {
  beginAccountDeletion,
  countObjectIndexes,
  deletePendingDeletion,
  failPendingDeletion,
  finishAccountDeletion,
  listPendingDeletions,
  markAccountDeletionFailed,
  markDeleted,
  markDeletionReceiptComplete,
  purgeObjectIndexes,
  purgeUsageLog,
  type PendingDeletionRow,
} from '../meta/d1';
import { deleteAccountObjects } from '../storage/r2';
import type { UserData } from '../store/user-data';

const MAX_R2_ROUNDS = 6;

export interface ConsumedDeletion {
  sub_hash: string;
  ok: boolean;
  deleted_commitments: number;
  deleted_signals: number;
  deleted_object_keys: number;
  deleted_object_index_rows: number;
  error?: string;
}

export interface ConsumeDeletionsResult {
  consumed: number;
  failed: number;
  results: ConsumedDeletion[];
}

function hubFor(env: Env, sub: string): UserData {
  if (!env.USER_HUB) throw new Error('user hub not bound');
  return env.USER_HUB.get(env.USER_HUB.idFromName(sub)) as unknown as UserData;
}

async function purgeObjects(env: Env, sub: string): Promise<{ keys: number; indexRows: number }> {
  if (!env.DB || !env.JELLIT_OBJECTS) throw new Error('d1 or r2 not bound');
  const keys = new Set<string>();
  let indexRows = 0;
  let previous: string | null = null;

  for (let round = 0; round < MAX_R2_ROUNDS; round += 1) {
    const result = await deleteAccountObjects(env, sub);
    for (const key of result.keys) keys.add(key);
    const signature = result.keys.join('\u0000');
    if (signature !== previous) {
      previous = signature;
      continue;
    }
    indexRows += await purgeObjectIndexes(env.DB, sub, result.keys);
    if ((await countObjectIndexes(env.DB, sub)) === 0) {
      return { keys: keys.size, indexRows };
    }
    previous = null;
  }
  throw new Error('object deletion did not stabilize');
}

async function consumeOne(env: Env, row: PendingDeletionRow): Promise<ConsumedDeletion> {
  if (!env.DB) throw new Error('d1 not bound');
  const db = env.DB;
  const base: ConsumedDeletion = {
    sub_hash: row.sub_hash,
    ok: false,
    deleted_commitments: 0,
    deleted_signals: 0,
    deleted_object_keys: 0,
    deleted_object_index_rows: 0,
  };

  const { token } = await beginAccountDeletion(db, row.sub);
  try {
    const hub = hubFor(env, row.sub);
    const deleted = await hub.deleteAllData();
    const objects = await purgeObjects(env, row.sub);

    const dump = await hub.exportDump();
    if (!dumpIsEmpty(dump)) throw new Error('user hub still has rows after purge');

    // 清理成功后删除用量行并把账号索引置为 deleted（幂等），再推进回执。
    await purgeUsageLog(db, row.sub);
    await markDeleted(db, row.sub);
    // 清理与零行校验都完成后才推进回执；barrier 仍在，上传不会在 complete 之前恢复。
    const completed = await markDeletionReceiptComplete(db, row.sub);
    if (completed === 0) throw new Error('deletion receipt missing');
    await finishAccountDeletion(db, row.sub, token);
    await deletePendingDeletion(db, row.sub_hash);

    return {
      ...base,
      ok: true,
      deleted_commitments: deleted.deleted_commitments,
      deleted_signals: deleted.deleted_signals,
      deleted_object_keys: objects.keys,
      deleted_object_index_rows: objects.indexRows,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await markAccountDeletionFailed(db, row.sub, token, message).catch(() => {});
    await failPendingDeletion(db, row.sub_hash, message).catch(() => {});
    return { ...base, error: message };
  }
}

/** 消费所有未完成 pending_deletions；单行失败不影响其他行，失败行保留供重试。 */
export async function consumePendingDeletions(
  env: Env,
  options: { limit?: number } = {},
): Promise<ConsumeDeletionsResult> {
  if (!env.DB) throw new Error('d1 not bound');
  const rows = await listPendingDeletions(env.DB, options.limit ?? 20);
  const results: ConsumedDeletion[] = [];
  for (const row of rows) {
    results.push(await consumeOne(env, row));
  }
  return {
    consumed: results.filter((entry) => entry.ok).length,
    failed: results.filter((entry) => !entry.ok).length,
    results,
  };
}
