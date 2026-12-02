import { Hono } from 'hono';
import type { AppEnv } from '../app';

export const me = new Hono<AppEnv>();

const MAX_NICK = 64;

me.delete('/data', async (c) => {
  const out = await c.get('hub').deleteAllData();
  return c.json({
    deleted_commitments: out.deleted_commitments,
    deleted_signals: out.deleted_signals,
    message: '已删除你在 JellIt 的全部数据',
  });
});

// 资料：昵称（用户名，非唯一）。邮箱来自 CausallyID 账号（App 从 ID 令牌里读），
// App 不直接连数据面，读写都经 Worker。
me.get('/profile', async (c) => {
  const profile = await c.get('hub').readProfile();
  return c.json({ id: c.get('userId'), nickname: profile.nickname });
});

me.put('/profile', async (c) => {
  const body = await c.req.json<{ nickname?: unknown }>();
  if (typeof body.nickname !== 'string') return c.json({ detail: '昵称不能为空' }, 400);
  const nickname = body.nickname.trim();
  if (!nickname) return c.json({ detail: '昵称不能为空' }, 400);
  if (nickname.length > MAX_NICK) return c.json({ detail: `昵称最长 ${MAX_NICK} 个字符` }, 400);
  await c.get('hub').writeProfile({ nickname });
  return c.json({ id: c.get('userId'), nickname });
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
