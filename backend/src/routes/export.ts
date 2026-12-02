// 账号导出：POST /v1/me/export。
// 只返回 JSON：manifest、DO 转储引用与对象清单；不内联 DO 内容，也不内联附件正文或 HTML。
// 对象清单来自 D1 object_index 的存活行，已删除/擦除的对象不出现。
import { Hono } from 'hono';
import type { AppEnv } from '../app';
import { exportAccount } from '../storage/r2';
import { storageErrorResponse } from './attachments';

export const accountExport = new Hono<AppEnv>();

accountExport.post('/export', async (c) => {
  try {
    return c.json(await exportAccount(c.env, c.get('userId')));
  } catch (err) {
    return storageErrorResponse(c, err);
  }
});
