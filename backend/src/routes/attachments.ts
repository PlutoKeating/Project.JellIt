// 附件路由：POST /v1/attachments、GET /v1/attachments/:id。
// 鉴权与 userId 由 app 的 /v1/* 中间件负责；这里只做存储调用与状态码映射。
// 桶不可公开访问，也不返回任何公开 URL。
import { Hono } from 'hono';
import type { Context } from 'hono';
import type { AppEnv } from '../app';
import {
  getAttachment,
  MAX_ATTACHMENT_BYTES,
  putAttachment,
  StorageError,
} from '../storage/r2';

export const attachments = new Hono<AppEnv>();

/** 存储层错误 → HTTP；绑定缺失 fail closed（503），其余是请求问题。 */
export function storageErrorResponse(c: Context<AppEnv>, err: unknown): Response {
  if (!(err instanceof StorageError)) throw err;
  switch (err.code) {
    case 'r2_not_bound':
      return c.json({ detail: 'r2 not bound' }, 503);
    case 'd1_not_bound':
      return c.json({ detail: 'd1 not bound' }, 503);
    case 'too_large':
      return c.json({ detail: 'attachment too large' }, 413);
    case 'invalid_id':
    case 'invalid_kind':
      return c.json({ detail: 'invalid attachment' }, 400);
    case 'invalid_key':
      return c.json({ detail: 'invalid object key' }, 400);
    case 'invalid_content':
      return c.json({ detail: 'invalid attachment content' }, 400);
  }
}

// 正文以原始字节上传，content-type 存进 R2 的 httpMetadata；文件名不参与键，也不落库。
attachments.post('/', async (c) => {
  const declared = Number(c.req.header('content-length'));
  if (Number.isFinite(declared) && declared > MAX_ATTACHMENT_BYTES) {
    return c.json({ detail: 'attachment too large' }, 413);
  }
  try {
    const stored = await putAttachment(c.env, c.get('userId'), {
      content: await c.req.arrayBuffer(),
      contentType: c.req.header('content-type'),
    });
    return c.json(
      {
        id: stored.id,
        kind: stored.kind,
        bytes: stored.bytes,
        sha256: stored.sha256,
        created_at: stored.createdAt,
      },
      201,
    );
  } catch (err) {
    return storageErrorResponse(c, err);
  }
});

attachments.get('/:id', async (c) => {
  try {
    const found = await getAttachment(c.env, c.get('userId'), c.req.param('id'));
    if (!found) return c.json({ detail: 'not found' }, 404);
    return new Response(found.body, {
      headers: {
        'content-type': found.contentType,
        'cache-control': 'private, no-store',
        'x-content-type-options': 'nosniff',
      },
    });
  } catch (err) {
    return storageErrorResponse(c, err);
  }
});
