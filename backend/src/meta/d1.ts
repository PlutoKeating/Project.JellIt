// D1 跨用户索引与管理元数据：账号、设备、到期窗口、对象索引、用量与管理配置。
// 只放索引与元数据，不放标题、正文、原因或 payload；用户维度一律写 sub_hash（sub 的 sha256），
// 原始 sub 不出现在表、对象键或日志里。删除墓碑与清理任务由 Task 1 的 deleted_subs /
// pending_deletions 承担，这里只读取与更新索引，不假装有跨存储事务。
import { isDeleted, subHash } from '../lib/causally';

export { isDeleted };

/** meta/d1 只依赖 prepare/batch；单测用 node:sqlite 实现同形门面。 */
export type MetaDb = Pick<D1Database, 'prepare' | 'batch'>;

export class MetaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MetaError';
  }
}

export interface AccountRow {
  sub_hash: string;
  status: string;
  created_at: number;
}

export interface DeviceRow {
  sub_hash: string;
  device_id: string;
  platform: string;
  push_token: string | null;
  last_seen: number;
}

export interface DueWindowRow {
  sub_hash: string;
  item_id: string;
  window_id: string;
  start_at: number;
  end_at: number;
  state: string;
}

export interface ObjectRow {
  sub_hash: string;
  object_key: string;
  kind: string;
  bytes: number;
  sha256: string;
  created_at: number;
  deleted_at: number | null;
}

export interface MetaSummary {
  accounts: { active: number; deleted: number };
  devices: number;
  dueWindows: number;
  objects: { live: number; bytes: number };
  usage24h: number;
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

async function hashedSub(sub: string): Promise<string> {
  if (!sub) throw new MetaError('sub is required');
  return subHash(sub);
}

function required(value: string, field: string): string {
  if (!value) throw new MetaError(`${field} is required`);
  return value;
}

/** 首访建账号（幂等）：同一 sub 重复调用不新建、不改 created_at。 */
export async function ensureAccount(db: MetaDb, sub: string, now = Date.now()): Promise<AccountRow> {
  const hash = await hashedSub(sub);
  await db
    .prepare("INSERT OR IGNORE INTO accounts (sub_hash, status, created_at) VALUES (?, 'active', ?)")
    .bind(hash, now)
    .run();
  const row = await db
    .prepare('SELECT sub_hash, status, created_at FROM accounts WHERE sub_hash = ?')
    .bind(hash)
    .first<AccountRow>();
  if (!row) throw new MetaError('account row unavailable');
  return row;
}

/**
 * 在 D1 记录账号已删除：写 deleted_subs 墓碑（410 的唯一来源）并把 accounts 置为 deleted。
 * 同一个 D1 batch 提交；不创建 pending_deletions（清理任务由删除事件创建）。
 */
export async function markDeleted(db: MetaDb, sub: string, now = Date.now()): Promise<{ subHash: string }> {
  const hash = await hashedSub(sub);
  await db.batch([
    db.prepare('INSERT OR IGNORE INTO deleted_subs (sub_hash, deleted_at) VALUES (?, ?)').bind(hash, now),
    db
      .prepare(
        `INSERT INTO accounts (sub_hash, status, created_at) VALUES (?, 'deleted', ?)
         ON CONFLICT(sub_hash) DO UPDATE SET status = 'deleted'`,
      )
      .bind(hash, now),
  ]);
  return { subHash: hash };
}

export interface AccountDeletionBarrier {
  sub_hash: string;
  state: 'deleting' | 'failed';
  started_at: number;
  updated_at: number;
  last_error: string | null;
}

export interface DeletionReceiptRow {
  sub_hash: string;
  deleted_at: number;
  kind: string;
  version: number;
  state: 'scheduled' | 'complete';
}

/**
 * 删除 capability 回执：sub_hash 是凭证，也是主键；INSERT OR IGNORE 保证重放幂等。
 * 只写删除时间、类型与版本，不写账号名、标题或任何正文。必须在任何清理之前调用。
 */
export async function putDeletionReceipt(
  db: MetaDb,
  sub: string,
  input: { kind: string; version?: number; now?: number },
): Promise<{ receipt: string; deletedAt: number; kind: string; version: number; state: 'scheduled' }> {
  const hash = await hashedSub(sub);
  const kind = required(input.kind, 'kind');
  const version = input.version ?? 1;
  if (!Number.isInteger(version) || version < 1) throw new MetaError('version must be a positive integer');
  const now = input.now ?? Date.now();
  await db
    .prepare(
      "INSERT OR IGNORE INTO deletion_receipts (sub_hash, deleted_at, kind, version, state) VALUES (?, ?, ?, ?, 'scheduled')",
    )
    .bind(hash, now, kind, version)
    .run();
  return { receipt: hash, deletedAt: now, kind, version, state: 'scheduled' };
}

/** 清理成功后把回执推进到 complete；失败路径不调用，保持 scheduled。 */
export async function markDeletionReceiptComplete(db: MetaDb, sub: string): Promise<number> {
  const hash = await hashedSub(sub);
  const result = await db
    .prepare("UPDATE deletion_receipts SET state = 'complete' WHERE sub_hash = ?")
    .bind(hash)
    .run();
  return Number(result.meta.changes);
}

/** 只读 capability 回执；非法/未知一律返回 null，路由统一 404，避免把格式错误与存在性分开。 */
export async function getDeletionReceipt(db: MetaDb, receipt: string): Promise<DeletionReceiptRow | null> {
  const hash = receipt.trim().toLowerCase();
  if (!SHA256_HEX.test(hash)) return null;
  return db
    .prepare('SELECT sub_hash, deleted_at, kind, version, state FROM deletion_receipts WHERE sub_hash = ?')
    .bind(hash)
    .first<DeletionReceiptRow>();
}


/**
 * 开始用户主动删除：先写 D1 屏障，附件上传在此后一律拒绝。
 * 返回本次运行的 token；finish / mark-failed 必须带同一个 token，
 * 这样较慢的并发删除不会清掉或覆盖较新的 run。
 */
export async function beginAccountDeletion(
  db: MetaDb,
  sub: string,
  now = Date.now(),
): Promise<{ token: string }> {
  const hash = await hashedSub(sub);
  const token = crypto.randomUUID();
  await db
    .prepare(
      `INSERT INTO account_deletion_barriers (sub_hash, state, started_at, updated_at, last_error, token)
       VALUES (?, 'deleting', ?, ?, NULL, ?)
       ON CONFLICT(sub_hash) DO UPDATE SET
         state = 'deleting',
         started_at = excluded.started_at,
         updated_at = excluded.updated_at,
         last_error = NULL,
         token = excluded.token`,
    )
    .bind(hash, now, now, token)
    .run();
  return { token };
}

/** 只要屏障行存在（deleting 或 failed），上传就必须被拒绝。 */
export async function accountDeletionBlocked(db: MetaDb, sub: string): Promise<boolean> {
  const hash = await hashedSub(sub);
  const row = await db
    .prepare('SELECT 1 AS blocked FROM account_deletion_barriers WHERE sub_hash = ?')
    .bind(hash)
    .first<{ blocked: number }>();
  return row !== null;
}

/** 清理失败：只在 token 仍属于当前 run 时记录，较慢的旧 run 不覆盖新状态。 */
export async function markAccountDeletionFailed(
  db: MetaDb,
  sub: string,
  token: string,
  error: string,
  now = Date.now(),
): Promise<void> {
  const hash = await hashedSub(sub);
  await db
    .prepare(
      `UPDATE account_deletion_barriers
       SET state = 'failed', updated_at = ?, last_error = ?
       WHERE sub_hash = ? AND token = ?`,
    )
    .bind(now, error.slice(0, 500), hash, token)
    .run();
}

/** 只有 DO/R2/D1 都清理成功且 token 仍匹配时才解除屏障，恢复上传。 */
export async function finishAccountDeletion(db: MetaDb, sub: string, token: string): Promise<void> {
  const hash = await hashedSub(sub);
  await db
    .prepare('DELETE FROM account_deletion_barriers WHERE sub_hash = ? AND token = ?')
    .bind(hash, token)
    .run();
}

export interface DeviceInput {
  deviceId: string;
  platform: string;
  pushToken?: string | null;
  lastSeen?: number;
}

/** 设备登记（幂等）：同一 (sub, device_id) 更新平台、推送令牌与最后在线。 */
export async function registerDevice(db: MetaDb, sub: string, device: DeviceInput): Promise<DeviceRow> {
  const hash = await hashedSub(sub);
  const deviceId = required(device.deviceId, 'deviceId');
  const platform = required(device.platform, 'platform');
  const lastSeen = device.lastSeen ?? Date.now();
  await db
    .prepare(
      `INSERT INTO devices (sub_hash, device_id, platform, push_token, last_seen)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(sub_hash, device_id) DO UPDATE SET
         platform = excluded.platform,
         push_token = excluded.push_token,
         last_seen = excluded.last_seen`,
    )
    .bind(hash, deviceId, platform, device.pushToken ?? null, lastSeen)
    .run();
  const row = await db
    .prepare('SELECT sub_hash, device_id, platform, push_token, last_seen FROM devices WHERE sub_hash = ? AND device_id = ?')
    .bind(hash, deviceId)
    .first<DeviceRow>();
  if (!row) throw new MetaError('device row unavailable');
  return row;
}

export interface DueWindowInput {
  itemId: string;
  windowId: string;
  startAt: number;
  endAt: number;
  state: string;
}

/** 到期窗口索引（幂等）：同一 (sub, window_id) 覆盖时间与状态，不存原因或正文。 */
export async function putDueWindow(db: MetaDb, sub: string, window: DueWindowInput): Promise<DueWindowRow> {
  const hash = await hashedSub(sub);
  const itemId = required(window.itemId, 'itemId');
  const windowId = required(window.windowId, 'windowId');
  const state = required(window.state, 'state');
  if (!Number.isFinite(window.startAt) || !Number.isFinite(window.endAt)) {
    throw new MetaError('startAt and endAt must be finite numbers');
  }
  if (window.endAt < window.startAt) throw new MetaError('endAt must not be before startAt');
  await db
    .prepare(
      `INSERT INTO due_windows (sub_hash, item_id, window_id, start_at, end_at, state)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(sub_hash, window_id) DO UPDATE SET
         item_id = excluded.item_id,
         start_at = excluded.start_at,
         end_at = excluded.end_at,
         state = excluded.state`,
    )
    .bind(hash, itemId, windowId, window.startAt, window.endAt, state)
    .run();
  const row = await db
    .prepare(
      'SELECT sub_hash, item_id, window_id, start_at, end_at, state FROM due_windows WHERE sub_hash = ? AND window_id = ?',
    )
    .bind(hash, windowId)
    .first<DueWindowRow>();
  if (!row) throw new MetaError('due window row unavailable');
  return row;
}

/** 清掉一个到期窗口索引；返回是否确有该行。 */
export async function clearDueWindow(db: MetaDb, sub: string, windowId: string): Promise<boolean> {
  const hash = await hashedSub(sub);
  const result = await db
    .prepare('DELETE FROM due_windows WHERE sub_hash = ? AND window_id = ?')
    .bind(hash, required(windowId, 'windowId'))
    .run();
  return Number(result.meta.changes) > 0;
}

export interface ObjectInput {
  objectKey: string;
  kind: string;
  bytes: number;
  sha256: string;
  createdAt?: number;
}

/**
 * 写对象索引（幂等）：同一 (sub, object_key) 覆盖大小、指纹与类型；重新上传会清掉 deleted_at。
 * 对象键必须位于本账号的 u/<sub_hash>/ 命名空间；前缀本身证明归属，不做原始 sub 子串检查
 * （短 sub 可能天然出现在 'u/' 或 'attachments' 里）。
 */
export async function putObject(db: MetaDb, sub: string, object: ObjectInput): Promise<ObjectRow> {
  const hash = await hashedSub(sub);
  const objectKey = required(object.objectKey, 'objectKey');
  const kind = required(object.kind, 'kind');
  if (!objectKey.startsWith(`u/${hash}/`)) throw new MetaError(`object key must be under u/${hash}/`);
  if (!Number.isInteger(object.bytes) || object.bytes < 0) throw new MetaError('bytes must be a non-negative integer');
  if (!SHA256_HEX.test(object.sha256)) throw new MetaError('sha256 must be 64 lowercase hex characters');
  const createdAt = object.createdAt ?? Date.now();
  await db
    .prepare(
      `INSERT INTO object_index (sub_hash, object_key, kind, bytes, sha256, created_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(sub_hash, object_key) DO UPDATE SET
         kind = excluded.kind,
         bytes = excluded.bytes,
         sha256 = excluded.sha256,
         deleted_at = NULL`,
    )
    .bind(hash, objectKey, kind, object.bytes, object.sha256, createdAt)
    .run();
  const row = await db
    .prepare(
      'SELECT sub_hash, object_key, kind, bytes, sha256, created_at, deleted_at FROM object_index WHERE sub_hash = ? AND object_key = ?',
    )
    .bind(hash, objectKey)
    .first<ObjectRow>();
  if (!row) throw new MetaError('object row unavailable');
  return row;
}

/**
 * 为附件上传预留索引行：只有屏障不存在时才写入。
 * 返回 false 表示账号正在删除，调用方必须拒绝上传且不得写 R2。
 * 预留成功后调用方仍需在 R2 写入后复查屏障与索引行，避免删除窗口内留下孤儿对象。
 */
export async function reserveObject(db: MetaDb, sub: string, object: ObjectInput): Promise<boolean> {
  const hash = await hashedSub(sub);
  const objectKey = required(object.objectKey, 'objectKey');
  const kind = required(object.kind, 'kind');
  if (!objectKey.startsWith(`u/${hash}/`)) throw new MetaError(`object key must be under u/${hash}/`);
  if (!Number.isInteger(object.bytes) || object.bytes < 0) throw new MetaError('bytes must be a non-negative integer');
  if (!SHA256_HEX.test(object.sha256)) throw new MetaError('sha256 must be 64 lowercase hex characters');
  const createdAt = object.createdAt ?? Date.now();
  const result = await db
    .prepare(
      `INSERT INTO object_index (sub_hash, object_key, kind, bytes, sha256, created_at)
       SELECT ?, ?, ?, ?, ?, ?
       WHERE NOT EXISTS (SELECT 1 FROM account_deletion_barriers WHERE sub_hash = ?)
       ON CONFLICT(sub_hash, object_key) DO UPDATE SET
         kind = excluded.kind,
         bytes = excluded.bytes,
         sha256 = excluded.sha256,
         deleted_at = NULL
       WHERE NOT EXISTS (
         SELECT 1 FROM account_deletion_barriers WHERE sub_hash = excluded.sub_hash
       )`,
    )
    .bind(hash, objectKey, kind, object.bytes, object.sha256, createdAt, hash)
    .run();
  return Number(result.meta.changes) > 0;
}

/** 按 sub 枚举对象索引，默认只看未删除；可按 kind 过滤。 */
export async function listObjects(
  db: MetaDb,
  sub: string,
  options: { includeDeleted?: boolean; kind?: string } = {},
): Promise<ObjectRow[]> {
  const hash = await hashedSub(sub);
  const params: unknown[] = [hash];
  let sql =
    'SELECT sub_hash, object_key, kind, bytes, sha256, created_at, deleted_at FROM object_index WHERE sub_hash = ?';
  if (options.kind) {
    sql += ' AND kind = ?';
    params.push(options.kind);
  }
  if (!options.includeDeleted) sql += ' AND deleted_at IS NULL';
  sql += ' ORDER BY created_at, object_key';
  const rows = await db
    .prepare(sql)
    .bind(...params)
    .all<ObjectRow>();
  return rows.results;
}

/**
 * 账号删除时的 D1 索引处理：软删对象索引并清掉设备、到期窗口。
 * 用一条 `UPDATE ... RETURNING object_key` 原子取得本轮软删的键（不再是先查后写）。
 * 删除流程（Task 8）必须重放本函数，直到返回的键集合稳定，再完成 pending 行；
 * 这样并发/重试期间新写入的对象不会漏删。
 */
export async function deleteIndexes(
  db: MetaDb,
  sub: string,
  now = Date.now(),
): Promise<{ subHash: string; objectKeys: string[] }> {
  const hash = await hashedSub(sub);
  const results = await db.batch([
    db
      .prepare(
        'UPDATE object_index SET deleted_at = COALESCE(deleted_at, ?) WHERE sub_hash = ? RETURNING object_key',
      )
      .bind(now, hash),
    db.prepare('DELETE FROM devices WHERE sub_hash = ?').bind(hash),
    db.prepare('DELETE FROM due_windows WHERE sub_hash = ?').bind(hash),
  ]);
  const updated = (results[0]?.results ?? []) as { object_key: string }[];
  return {
    subHash: hash,
    objectKeys: updated.map((row) => row.object_key).sort(),
  };
}

/**
 * 用户主动删除账号数据时硬删对象索引（不是软删）。
 * 只应在 deleteAccountObjects 已成功删除 R2 对象后调用；失败时保留索引，
 * 让调用方返回“附件未删完”，而不是谎报全部删除。
 */
export async function purgeObjectIndexes(db: MetaDb, sub: string, keys?: string[]): Promise<number> {
  const hash = await hashedSub(sub);
  if (keys !== undefined && keys.length === 0) return 0;
  if (keys === undefined) {
    const result = await db.prepare('DELETE FROM object_index WHERE sub_hash = ?').bind(hash).run();
    return Number(result.meta.changes);
  }

  // D1 每条语句最多 100 个绑定参数；留 1 个给 sub_hash，每块最多 90 个键。
  const CHUNK = 90;
  let total = 0;
  for (let offset = 0; offset < keys.length; offset += CHUNK) {
    const chunk = keys.slice(offset, offset + CHUNK);
    const result = await db
      .prepare(`DELETE FROM object_index WHERE sub_hash = ? AND object_key IN (${chunk.map(() => '?').join(', ')})`)
      .bind(hash, ...chunk)
      .run();
    total += Number(result.meta.changes);
  }
  return total;
}

/** 删除循环用：确认该账号是否还剩索引行（包括软删行）。 */
export async function countObjectIndexes(db: MetaDb, sub: string): Promise<number> {
  const hash = await hashedSub(sub);
  const row = await db
    .prepare('SELECT count(*) AS n FROM object_index WHERE sub_hash = ?')
    .bind(hash)
    .first<{ n: number }>();
  return Number(row?.n ?? 0);
}

/** 删除任务超过这个年龄仍未完成就告警。 */
export const DELETION_BACKLOG_ALERT_MS = 86_400_000;

export interface PendingDeletionBacklog {
  total: number;
  byState: Record<string, number>;
  /** 未完成（completed_at IS NULL）的任务数；年龄与 24h 阈值只按这些行计算。 */
  open: number;
  oldestAgeMs: number | null;
  olderThan24h: number;
}

/** 待执行账号删除的积压：按 state 计数，并给出未完成行的最旧年龄与超过 24h 的数量。 */
export async function pendingDeletionBacklog(db: MetaDb, now = Date.now()): Promise<PendingDeletionBacklog> {
  const states = await db
    .prepare('SELECT state, count(*) AS total FROM pending_deletions GROUP BY state')
    .all<{ state: string; total: number }>();
  const byState: Record<string, number> = {};
  let total = 0;
  for (const row of states.results) {
    const stateTotal = Number(row.total);
    byState[row.state] = stateTotal;
    total += stateTotal;
  }
  const open = await db
    .prepare('SELECT count(*) AS total FROM pending_deletions WHERE completed_at IS NULL')
    .first<{ total: number }>();
  const oldest = await db
    .prepare('SELECT MIN(created_at) AS oldest FROM pending_deletions WHERE completed_at IS NULL')
    .first<{ oldest: number | null }>();
  const overdue = await db
    .prepare('SELECT count(*) AS total FROM pending_deletions WHERE completed_at IS NULL AND created_at < ?')
    .bind(now - DELETION_BACKLOG_ALERT_MS)
    .first<{ total: number }>();
  return {
    total,
    byState,
    open: Number(open?.total ?? 0),
    oldestAgeMs: oldest?.oldest == null ? null : Math.max(0, now - Number(oldest.oldest)),
    olderThan24h: Number(overdue?.total ?? 0),
  };
}

/** 两次删除积压告警之间的最短间隔。 */
export const DELETION_ALERT_COOLDOWN_MS = 86_400_000;

/** admin_config 里记录上次成功告警时间的 key（毫秒时间戳字符串）。 */
export const DELETION_ALERT_LAST_KEY = 'pending_deletion_alert_last_at';

/** 上次成功告警时间；没有记录或值不可解析时返回 null。 */
export async function lastDeletionAlertAt(db: MetaDb): Promise<number | null> {
  const row = await db
    .prepare('SELECT value FROM admin_config WHERE key = ?')
    .bind(DELETION_ALERT_LAST_KEY)
    .first<{ value: string }>();
  if (!row) return null;
  const at = Number(row.value);
  return Number.isFinite(at) ? at : null;
}

/** 告警成功后写入冷却起点（只在至少一个通道发送成功时调用）。 */
export async function recordDeletionAlert(db: MetaDb, at = Date.now()): Promise<void> {
  await db
    .prepare(
      `INSERT INTO admin_config (key, value, version, updated_at) VALUES (?, ?, 1, ?)
       ON CONFLICT(key) DO UPDATE SET
         value = excluded.value,
         version = admin_config.version + 1,
         updated_at = excluded.updated_at`,
    )
    .bind(DELETION_ALERT_LAST_KEY, String(at), at)
    .run();
}

/** 管理面板用的 D1 汇总：只有计数与字节数，不含任何用户内容。 */
export async function metaSummary(db: MetaDb, now = Date.now()): Promise<MetaSummary> {
  const statuses = await db
    .prepare('SELECT status, count(*) AS total FROM accounts GROUP BY status')
    .all<{ status: string; total: number }>();
  const active = Number(statuses.results.find((row) => row.status === 'active')?.total ?? 0);
  const deleted = Number(statuses.results.find((row) => row.status === 'deleted')?.total ?? 0);
  const devices = await db.prepare('SELECT count(*) AS total FROM devices').first<{ total: number }>();
  const due = await db.prepare('SELECT count(*) AS total FROM due_windows').first<{ total: number }>();
  const objects = await db
    .prepare('SELECT count(*) AS total, COALESCE(SUM(bytes), 0) AS bytes FROM object_index WHERE deleted_at IS NULL')
    .first<{ total: number; bytes: number }>();
  const usage = await db
    .prepare('SELECT COALESCE(SUM(quantity), 0) AS total FROM usage_log WHERE created_at >= ?')
    .bind(now - 86_400_000)
    .first<{ total: number }>();
  return {
    accounts: { active, deleted },
    devices: Number(devices?.total ?? 0),
    dueWindows: Number(due?.total ?? 0),
    objects: { live: Number(objects?.total ?? 0), bytes: Number(objects?.bytes ?? 0) },
    usage24h: Number(usage?.total ?? 0),
  };
}

export interface PendingDeletionRow {
  sub_hash: string;
  sub: string;
  jti: string;
  state: string;
  created_at: number;
}

/** 删除消费者每轮只取未完成行；limit 有上限，避免一次请求做过长时间。 */
export async function listPendingDeletions(db: MetaDb, limit = 20): Promise<PendingDeletionRow[]> {
  const capped = Math.max(1, Math.min(100, Math.floor(limit)));
  const rows = await db
    .prepare(
      `SELECT sub_hash, sub, jti, state, created_at
       FROM pending_deletions
       WHERE completed_at IS NULL
       ORDER BY created_at ASC
       LIMIT ?`,
    )
    .bind(capped)
    .all<PendingDeletionRow>();
  return rows.results;
}

/** 全部清理成功后删除任务行；重放事件会重新创建该行。 */
export async function deletePendingDeletion(db: MetaDb, subHash: string): Promise<void> {
  await db.prepare('DELETE FROM pending_deletions WHERE sub_hash = ?').bind(subHash).run();
}

/** 失败时保留 pending 行，只记录状态与错误，供下一轮重试。 */
export async function failPendingDeletion(db: MetaDb, subHash: string, error: string): Promise<void> {
  await db
    .prepare("UPDATE pending_deletions SET state = 'failed', last_error = ? WHERE sub_hash = ?")
    .bind(error.slice(0, 500), subHash)
    .run();
}

/** 账号清理时删除该 sub_hash 的用量行；usage_log 不含正文，但不应在账号删除后保留。 */
export async function purgeUsageLog(db: MetaDb, sub: string): Promise<number> {
  const hash = await hashedSub(sub);
  const result = await db.prepare('DELETE FROM usage_log WHERE sub_hash = ?').bind(hash).run();
  return Number(result.meta.changes);
}
