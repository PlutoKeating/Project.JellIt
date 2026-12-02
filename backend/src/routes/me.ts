import { Hono } from 'hono';
import type { AppEnv } from '../app';
import { subHash } from '../lib/causally';
import {
  beginAccountDeletion,
  countObjectIndexes,
  finishAccountDeletion,
  markAccountDeletionFailed,
  markDeletionReceiptComplete,
  purgeObjectIndexes,
  putDeletionReceipt,
} from '../meta/d1';
import { deleteAccountObjects, StorageError } from '../storage/r2';

export const me = new Hono<AppEnv>();

const MAX_NICK = 64;
const MAX_DELETE_ROUNDS = 6;

type DeleteStage = 'object_storage' | 'd1' | 'domain_store';

/** D1 运营错误统一带上可区分的 StorageError，路由才能返回 failure_stage: 'd1'。 */
async function asD1<T>(action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (err) {
    throw new StorageError('d1_operation_failed', (err as Error).message);
  }
}

function partialDeletion(
  counts: { commitments: number; signals: number; keys: number; indexRows: number },
  stage: DeleteStage,
  message: string,
): Record<string, unknown> {
  return {
    deleted_commitments: counts.commitments,
    deleted_signals: counts.signals,
    deleted_object_keys: counts.keys,
    deleted_object_index_rows: counts.indexRows,
    failure_stage: stage,
    message,
  };
}

// 删除全部用户数据：
// 1) 先写 D1 删除屏障，附件上传在清理完成前一律 409；
// 2) 清每用户 DO（事项、信号、资料、记忆、事件、behavior_cursors）；
// 3) 循环删除 R2 对象直到索引键集稳定，再只硬删这些键的 object_index 行；
// 4) 成功才解除屏障；任一步失败保留屏障并返回 503 的部分状态。
me.delete('/data', async (c) => {
  const userId = c.get('userId');
  const db = c.env.DB;
  if (!db) {
    return c.json(
      partialDeletion({ commitments: 0, signals: 0, keys: 0, indexRows: 0 }, 'd1', '无法开始删除（D1 未绑定），未删除任何数据'),
      503,
    );
  }
  if (!c.env.JELLIT_OBJECTS) {
    return c.json(
      partialDeletion(
        { commitments: 0, signals: 0, keys: 0, indexRows: 0 },
        'object_storage',
        '无法开始删除（R2 未绑定），未删除任何数据',
      ),
      503,
    );
  }

  let token: string;
  try {
    ({ token } = await beginAccountDeletion(db, userId));
  } catch (err) {
    return c.json(
      partialDeletion(
        { commitments: 0, signals: 0, keys: 0, indexRows: 0 },
        'd1',
        `无法开始删除（D1 不可用），未删除任何数据：${(err as Error).message}`,
      ),
      503,
    );
  }

  let out: { deleted_commitments: number; deleted_signals: number };
  try {
    await putDeletionReceipt(db, userId, { kind: 'user_data_delete', version: 1 });
  } catch (err) {
    const message = `无法写入删除回执（D1 不可用），未删除任何数据：${(err as Error).message}`;
    await markAccountDeletionFailed(db, userId, token, message).catch(() => {});
    return c.json(partialDeletion({ commitments: 0, signals: 0, keys: 0, indexRows: 0 }, 'd1', message), 503);
  }

  try {
    out = await c.get('hub').deleteAllData();
  } catch (err) {
    const message = `事项数据删除未完成，附件尚未清理：${(err as Error).message}`;
    await markAccountDeletionFailed(db, userId, token, message).catch(() => {});
    return c.json(partialDeletion({ commitments: 0, signals: 0, keys: 0, indexRows: 0 }, 'domain_store', message), 503);
  }

  const keys = new Set<string>();
  let indexRows = 0;
  try {
    let previous: string | null = null;
    for (let round = 0; round < MAX_DELETE_ROUNDS; round += 1) {
      const result = await deleteAccountObjects(c.env, userId);
      for (const key of result.keys) keys.add(key);
      const signature = result.keys.join('\u0000');
      if (signature !== previous) {
        previous = signature;
        continue;
      }
      indexRows += await asD1(() => purgeObjectIndexes(db, userId, result.keys));
      if ((await asD1(() => countObjectIndexes(db, userId))) === 0) {
        await asD1(() => markDeletionReceiptComplete(db, userId));
        await asD1(() => finishAccountDeletion(db, userId, token));
        return c.json({
          deleted_commitments: out.deleted_commitments,
          deleted_signals: out.deleted_signals,
          deleted_object_keys: keys.size,
          deleted_object_index_rows: indexRows,
          message: '已删除你在 JellIt 的全部数据（含附件和对象索引）',
        });
      }
      previous = null;
    }
    throw new StorageError('r2_operation_failed', 'object deletion did not stabilize');
  } catch (err) {
    const stage: DeleteStage =
      err instanceof StorageError && err.code === 'd1_operation_failed' ? 'd1' : 'object_storage';
    const message =
      stage === 'd1'
        ? '已删除事项与信号；D1 对象索引清理未完成，R2 对象可能未全部删除，请稍后重试。'
        : '已删除事项与信号；R2 对象删除未完成（对象存储不可用），请稍后重试。';
    await markAccountDeletionFailed(db, userId, token, message).catch(() => {});
    return c.json(
      partialDeletion(
        { commitments: out.deleted_commitments, signals: out.deleted_signals, keys: keys.size, indexRows },
        stage,
        message,
      ),
      503,
    );
  }
});

// 资料：昵称（用户名，非唯一）。邮箱来自 CausallyID 账号（App 从 ID 令牌里读），
// App 不直接连数据面，读写都经 Worker。对外只给 sub 的派生 id，不返回原始 sub。
me.get('/profile', async (c) => {
  const profile = await c.get('hub').readProfile();
  return c.json({ account_id: await subHash(c.get('userId')), nickname: profile.nickname });
});

me.put('/profile', async (c) => {
  const body = await c.req.json<{ nickname?: unknown }>();
  if (typeof body.nickname !== 'string') return c.json({ detail: '昵称不能为空' }, 400);
  const nickname = body.nickname.trim();
  if (!nickname) return c.json({ detail: '昵称不能为空' }, 400);
  if (nickname.length > MAX_NICK) return c.json({ detail: `昵称最长 ${MAX_NICK} 个字符` }, 400);
  await c.get('hub').writeProfile({ nickname });
  return c.json({ account_id: await subHash(c.get('userId')), nickname });
});

// B9：时区（每次启动采集，变化时 App 内显式询问）
me.put('/timezone', async (c) => {
  const body = await c.req.json<{ timezone?: string }>();
  const tz = (body.timezone ?? '').trim();
  if (!tz) return c.json({ detail: 'timezone is required' }, 422);
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
  } catch {
    return c.json({ detail: 'invalid timezone' }, 422);
  }
  await c.get('hub').writeProfile({ timezone: tz });
  return c.json({ timezone: tz });
});
