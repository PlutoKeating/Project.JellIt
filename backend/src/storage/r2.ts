// R2 附件与导出对象存储。
//
// 对象键固定为 `u/<sha256(sub)>/<kind>/<contentId>`：键里没有原始 sub、文件名或正文，
// 桶保持私有，不生成或返回公开 URL。D1 的 object_index 是账号维度的唯一枚举来源；
// 删除与导出都从它取键，绝不调用 bucket.list 按前缀猜对象。
// R2 与 D1 没有跨存储事务：写入先落 R2 再写索引（索引失败时回收本次对象），
// 删除先查索引再删 R2，最后软删索引；重放安全。
import { isDeleted, subHash } from '../lib/causally';
import {
  accountDeletionBlocked,
  deleteIndexes,
  listObjects,
  reserveObject,
  type MetaDb,
  type ObjectRow,
} from '../meta/d1';

export const ATTACHMENT_KIND = 'attachments';
export const EXPORT_KIND = 'exports';
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

const OBJECT_KINDS = new Set([ATTACHMENT_KIND, EXPORT_KIND]);
const CONTENT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const DEFAULT_CONTENT_TYPE = 'application/octet-stream';
const MAX_CONTENT_TYPE = 255;

export type StorageErrorCode =
  | 'r2_not_bound'
  | 'd1_not_bound'
  | 'r2_operation_failed'
  | 'd1_operation_failed'
  | 'account_deleting'
  | 'account_deleted'
  | 'too_large'
  | 'invalid_id'
  | 'invalid_kind'
  | 'invalid_key'
  | 'invalid_content';

export class StorageError extends Error {
  constructor(
    readonly code: StorageErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'StorageError';
  }
}

export interface R2ObjectBodyLike {
  size: number;
  httpMetadata?: { contentType?: string };
  arrayBuffer(): Promise<ArrayBuffer>;
}

/** R2Bucket 的最小子集；单测用内存门面实现同一形状。 */
export interface R2BucketLike {
  put(
    key: string,
    value: ArrayBuffer | Uint8Array,
    options?: { httpMetadata?: { contentType?: string } },
  ): Promise<unknown>;
  get(key: string): Promise<R2ObjectBodyLike | null>;
  delete(key: string | string[]): Promise<void>;
}

/** 只依赖 DB / R2 两个绑定，便于单测传门面。 */
export type StorageEnv = {
  DB?: MetaDb;
  JELLIT_OBJECTS?: R2BucketLike;
};

function requireDb(env: StorageEnv): MetaDb {
  if (!env.DB) throw new StorageError('d1_not_bound', 'D1 binding is required for object indexes');
  return env.DB;
}

function requireBucket(env: StorageEnv): R2BucketLike {
  if (!env.JELLIT_OBJECTS) throw new StorageError('r2_not_bound', 'R2 binding JELLIT_OBJECTS is required');
  return env.JELLIT_OBJECTS;
}

function contentTypeOf(raw: string | null | undefined): string {
  if (raw === null || raw === undefined) return DEFAULT_CONTENT_TYPE;
  const value = raw.trim();
  if (!value) return DEFAULT_CONTENT_TYPE;
  if (value.length > MAX_CONTENT_TYPE || /[\r\n]/.test(value)) {
    throw new StorageError('invalid_content', 'content type is not a single short header value');
  }
  return value;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const data = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  const digest = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function assertKind(kind: string): string {
  if (!OBJECT_KINDS.has(kind)) throw new StorageError('invalid_kind', `unsupported object kind: ${kind}`);
  return kind;
}

function assertContentId(id: string): string {
  if (!CONTENT_ID.test(id)) {
    throw new StorageError('invalid_id', 'content id must be 1-64 URL-safe characters');
  }
  return id;
}

/** 生成账号命名空间内的对象键；调用方不应自行拼接。 */
export async function objectKeyFor(sub: string, kind: string, contentId: string): Promise<string> {
  const hash = await subHash(sub);
  return `u/${hash}/${assertKind(kind)}/${assertContentId(contentId)}`;
}

export interface AttachmentInput {
  content: ArrayBuffer | Uint8Array;
  contentType?: string | null;
  /** 可选显式 id；默认由 crypto.randomUUID() 生成，绝不由正文派生。 */
  id?: string;
}

export interface StoredAttachment {
  id: string;
  key: string;
  kind: typeof ATTACHMENT_KIND;
  bytes: number;
  sha256: string;
  createdAt: number;
  contentType: string;
}

/** 写入附件：先落 R2，再写 D1 对象索引；索引失败时删掉刚落的对象。 */
export async function putAttachment(
  env: StorageEnv,
  sub: string,
  input: AttachmentInput,
): Promise<StoredAttachment> {
  const db = requireDb(env);
  const bucket = requireBucket(env);
  const body = input.content instanceof Uint8Array ? input.content : new Uint8Array(input.content);
  if (body.byteLength > MAX_ATTACHMENT_BYTES) {
    throw new StorageError('too_large', `attachment exceeds ${MAX_ATTACHMENT_BYTES} bytes`);
  }

  const id = assertContentId(input.id ?? crypto.randomUUID());
  const contentType = contentTypeOf(input.contentType);
  const key = await objectKeyFor(sub, ATTACHMENT_KIND, id);
  const hash = await subHash(sub);
  const sha256 = await sha256Hex(body);

  // 先原子地占索引行（屏障存在则不写），再写 R2，最后复查屏障/索引行。
  // 删除循环每轮都会重新枚举索引，因此“占位后 R2 写入前/后进入删除窗口”的对象
  // 要么被删除循环看到，要么在这里复查失败并回滚 R2，不会留下孤儿。
  let reserved = false;
  let objectWritten = false;
  try {
    reserved = await reserveObject(db, sub, {
      objectKey: key,
      kind: ATTACHMENT_KIND,
      bytes: body.byteLength,
      sha256,
    });
    if (!reserved) throw new StorageError('account_deleting', 'account deletion in progress');

    await bucket.put(key, body, { httpMetadata: { contentType } });
    objectWritten = true;

    const row = await liveReservedObject(db, hash, key);
    if (!row) {
      await bucket.delete(key);
      objectWritten = false;
      throw new StorageError('account_deleting', 'account deletion in progress');
    }

    return {
      id,
      key,
      kind: ATTACHMENT_KIND,
      bytes: row.bytes,
      sha256: row.sha256,
      createdAt: row.created_at,
      contentType,
    };
  } catch (err) {
    let compensationFailed = false;
    if (objectWritten) {
      try {
        await bucket.delete(key);
        objectWritten = false;
      } catch (cleanupErr) {
        compensationFailed = true;
        console.error('attachment object compensation delete failed', {
          objectKey: key,
          error: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
        });
      }
    }
    // R2 对象没删掉时保留索引行：它是重试/删除消费者唯一能找到该对象的指针。
    if (!objectWritten && reserved) {
      try {
        await db
          .prepare('DELETE FROM object_index WHERE sub_hash = ? AND object_key = ?')
          .bind(hash, key)
          .run();
      } catch (cleanupErr) {
        console.error('attachment index compensation delete failed', {
          objectKey: key,
          error: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
        });
      }
    }
    if (compensationFailed) {
      throw new StorageError('r2_operation_failed', `attachment compensation delete failed: ${(err as Error).message}`);
    }
    throw err;
  }
}

export interface RetrievedAttachment {
  id: string;
  key: string;
  body: Uint8Array<ArrayBuffer>;
  contentType: string;
  bytes: number;
  sha256: string;
}

/**
 * 按 id 读取附件。先用 D1 索引确认该对象属于请求者，再读 R2；
 * 不存在、属于其他 sub、或改过 id 都返回 null，不区分“没有”和“无权”。
 */
export async function getAttachment(
  env: StorageEnv,
  sub: string,
  id: string,
): Promise<RetrievedAttachment | null> {
  const db = requireDb(env);
  const bucket = requireBucket(env);
  if (!CONTENT_ID.test(id)) return null;

  const key = await objectKeyFor(sub, ATTACHMENT_KIND, id);
  const row = await findIndexedObject(db, await subHash(sub), key);
  if (!row) return null;

  const object = await bucket.get(key);
  if (!object) return null;
  const body = new Uint8Array(await object.arrayBuffer());
  return {
    id,
    key,
    body,
    contentType: object.httpMetadata?.contentType ?? DEFAULT_CONTENT_TYPE,
    bytes: body.byteLength,
    sha256: row.sha256,
  };
}

export interface ListedObject {
  key: string;
  kind: string;
  bytes: number;
  sha256: string;
  createdAt: number;
}

/**
 * 列出本账号索引中的对象。prefix 只能是 `u/<sha256(sub)>/` 的子集，
 * 不能借其他账号的前缀探测对象。实现只读 D1 索引，不做桶级列举。
 */
export async function listPrefix(
  env: StorageEnv,
  sub: string,
  options: { kind?: string; prefix?: string } = {},
): Promise<ListedObject[]> {
  const db = requireDb(env);
  const base = `u/${await subHash(sub)}/`;
  const prefix = options.prefix ?? base;
  if (!prefix.startsWith(base) || prefix.includes('..')) {
    throw new StorageError('invalid_key', 'prefix must stay inside the account namespace');
  }
  if (options.kind !== undefined) assertKind(options.kind);

  const rows = await listObjects(db, sub, options.kind ? { kind: options.kind } : {});
  return rows
    .filter((row) => row.object_key.startsWith(prefix))
    .map(listedOf);
}

function listedOf(row: ObjectRow): ListedObject {
  return {
    key: row.object_key,
    kind: row.kind,
    bytes: row.bytes,
    sha256: row.sha256,
    createdAt: row.created_at,
  };
}

const OBJECT_COLUMNS = 'sub_hash, object_key, kind, bytes, sha256, created_at, deleted_at';

/** 单键直查，避免把整个账号的索引读进内存再过滤。 */
async function findIndexedObject(
  db: MetaDb,
  hash: string,
  key: string,
  includeDeleted = false,
): Promise<ObjectRow | null> {
  const row = await db
    .prepare(
      `SELECT ${OBJECT_COLUMNS} FROM object_index
       WHERE sub_hash = ? AND object_key = ?${includeDeleted ? '' : ' AND deleted_at IS NULL'}`,
    )
    .bind(hash, key)
    .first<ObjectRow>();
  return row ?? null;
}

/**
 * 上传提交后的原子复查：同一条 SQL 同时要求“索引行仍存活”且“没有删除屏障”。
 * 拆成两次查询会留下 row 读成功、删除完成后 barrier 读为 false 的窗口。
 */
async function liveReservedObject(db: MetaDb, hash: string, key: string): Promise<ObjectRow | null> {
  const row = await db
    .prepare(
      `SELECT oi.sub_hash, oi.object_key, oi.kind, oi.bytes, oi.sha256, oi.created_at, oi.deleted_at
       FROM object_index oi
       WHERE oi.sub_hash = ? AND oi.object_key = ? AND oi.deleted_at IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM account_deletion_barriers b WHERE b.sub_hash = oi.sub_hash
         )`,
    )
    .bind(hash, key)
    .first<ObjectRow>();
  return row ?? null;
}

/**
 * 删除单个对象：必须先在本账号的 D1 索引里找到该键，才允许动 R2。
 * 命名空间外的键与未索引的键返回同一个 no-op，调用方无法借返回值探测别处是否存在。
 */
export async function deleteObject(
  env: StorageEnv,
  sub: string,
  key: string,
): Promise<{ deleted: boolean; key: string }> {
  const db = requireDb(env);
  const bucket = requireBucket(env);
  const hash = await subHash(sub);
  const base = `u/${hash}/`;
  if (!key.startsWith(base) || key.includes('..')) return { deleted: false, key };

  const row = await findIndexedObject(db, hash, key, true);
  if (!row) return { deleted: false, key };

  await bucket.delete(key);
  await db
    .prepare(
      'UPDATE object_index SET deleted_at = COALESCE(deleted_at, ?) WHERE sub_hash = ? AND object_key = ?',
    )
    .bind(Date.now(), hash, key)
    .run();
  return { deleted: true, key };
}

export interface AccountObjectDeletion {
  subHash: string;
  keys: string[];
  deleted: number;
}

/**
 * 删除账号的全部对象：枚举来源只有 D1 object_index（含已软删行，供重试），
 * 逐个删 R2，最后软删索引。不调用 bucket.list，孤儿对象不会被“猜”出来。
 * 并发上传可能让键集在枚举后变化；Task 8 的清理必须重复本函数直到返回键集稳定。
 */
export async function deleteAccountObjects(
  env: StorageEnv,
  sub: string,
  now = Date.now(),
): Promise<AccountObjectDeletion> {
  const db = requireDb(env);
  const bucket = requireBucket(env);

  let rows: ObjectRow[];
  try {
    rows = await listObjects(db, sub, { includeDeleted: true });
  } catch (err) {
    throw new StorageError('d1_operation_failed', `object index read failed: ${(err as Error).message}`);
  }
  const keys = rows.map((row) => row.object_key);
  for (const key of keys) {
    try {
      await bucket.delete(key);
    } catch (err) {
      throw new StorageError('r2_operation_failed', `object delete failed: ${(err as Error).message}`);
    }
  }
  let indexes: Awaited<ReturnType<typeof deleteIndexes>>;
  try {
    indexes = await deleteIndexes(db, sub, now);
  } catch (err) {
    throw new StorageError('d1_operation_failed', `object index delete failed: ${(err as Error).message}`);
  }
  const allKeys = [...new Set([...keys, ...indexes.objectKeys])].sort();
  return { subHash: indexes.subHash, keys: allKeys, deleted: keys.length };
}

export interface AccountExport {
  manifest: {
    schema_version: number;
    generated_at: number;
    account_sub_hash: string;
    object_count: number;
    object_bytes: number;
  };
  /** DO 转储由 Task 8 的恢复路径产生；导出只给引用，不内联 DO 内容。 */
  do_dump: {
    binding: 'USER_HUB';
    method: 'exportDump';
    schema_version: number;
    included: false;
  };
  objects: ListedObject[];
}

export const EXPORT_SCHEMA_VERSION = 1;

/** 账号导出：manifest + DO 转储引用 + 存活对象清单；已软删对象不出现。 */
export async function exportAccount(env: StorageEnv, sub: string, now = Date.now()): Promise<AccountExport> {
  const db = requireDb(env);
  requireBucket(env);

  const rows = await listObjects(db, sub);
  const objects = rows.map(listedOf);
  return {
    manifest: {
      schema_version: EXPORT_SCHEMA_VERSION,
      generated_at: now,
      account_sub_hash: await subHash(sub),
      object_count: objects.length,
      object_bytes: objects.reduce((sum, row) => sum + row.bytes, 0),
    },
    do_dump: {
      binding: 'USER_HUB',
      method: 'exportDump',
      schema_version: EXPORT_SCHEMA_VERSION,
      included: false,
    },
    objects,
  };
}

export interface RestoredObject {
  restored: boolean;
  key: string;
}

/**
 * 备份恢复单个 R2 对象：只有 D1 object_index 仍有存活行、且内容哈希匹配时才写入桶。
 * 已软删/不存在的索引行返回 restored:false，避免从旧清单恢复已删除附件。
 */
export async function restoreAccountObject(
  env: StorageEnv,
  sub: string,
  key: string,
  body: ArrayBuffer | Uint8Array,
  contentType = DEFAULT_CONTENT_TYPE,
): Promise<RestoredObject> {
  const db = requireDb(env);
  const bucket = requireBucket(env);
  const hash = await subHash(sub);
  const base = `u/${hash}/`;
  if (!key.startsWith(base) || key.includes('..')) throw new StorageError('invalid_key', 'object key outside account namespace');

  if (await isDeleted(db, sub)) throw new StorageError('account_deleted', 'account is deleted; restore refused');
  if (await accountDeletionBlocked(db, sub)) {
    throw new StorageError('account_deleting', 'account deletion in progress; restore refused');
  }

  const row = await findIndexedObject(db, hash, key, false);
  if (!row) return { restored: false, key };

  const bytes = body instanceof Uint8Array ? new Uint8Array(body) : new Uint8Array(body);
  if ((await sha256Hex(bytes)) !== row.sha256) {
    throw new StorageError('invalid_content', 'restored object does not match index sha256');
  }
  if (bytes.byteLength !== row.bytes) {
    throw new StorageError('invalid_content', 'restored object does not match index size');
  }
  await bucket.put(key, bytes, { httpMetadata: { contentType } });
  return { restored: true, key };
}
