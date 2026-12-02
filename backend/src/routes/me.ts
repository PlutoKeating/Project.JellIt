import { Hono } from 'hono';
import type { AppEnv } from '../app';
import { subHash } from '../lib/causally';
import { purgeObjectIndexes } from '../meta/d1';
import { deleteAccountObjects, StorageError } from '../storage/r2';

export const me = new Hono<AppEnv>();

const MAX_NICK = 64;

// 删除全部用户数据：先清每用户 DO（事项、信号、资料、记忆、事件），再删 R2 对象并硬删 D1 索引。
// R2/D1 不可用时返回 503 与“事项已删、附件未删”的准确说明；不能声称全部删除。
me.delete('/data', async (c) => {
  const userId = c.get('userId');
  const out = await c.get('hub').deleteAllData();
  try {
    const objects = await deleteAccountObjects(c.env, userId);
    const indexed = await purgeObjectIndexes(c.env.DB!, userId);
    return c.json({
      deleted_commitments: out.deleted_commitments,
      deleted_signals: out.deleted_signals,
      deleted_attachments: objects.deleted,
      deleted_object_index_rows: indexed,
      message: '已删除你在 JellIt 的全部数据（含附件）',
    });
  } catch (err) {
    if (err instanceof StorageError && (err.code === 'r2_not_bound' || err.code === 'd1_not_bound')) {
      return c.json(
        {
          deleted_commitments: out.deleted_commitments,
          deleted_signals: out.deleted_signals,
          deleted_attachments: false,
          message: '已删除你在 JellIt 的事项与信号；附件和导出对象未删除（对象存储不可用），请稍后重试。',
        },
        503,
      );
    }
    throw err;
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
