// 系统配置（LLM、告警、agent 文档）存在 D1 admin_config：全局、跨用户、无正文。
// 每用户数据在 UserHub DO；这里只放运行时配置。值以 JSON 文本存储，TTL 缓存 + PUT 显式失效。
export interface ConfigParams {
  first<T = Record<string, unknown>>(): Promise<T | null>;
  run(): Promise<unknown>;
}

export interface ConfigStatement {
  bind(...values: unknown[]): ConfigParams;
}

export interface ConfigDb {
  prepare(sql: string): ConfigStatement;
}

interface CacheHit {
  value: unknown;
  version: number;
  fetchedAt: number;
}

const cache = new Map<string, CacheHit>();
const TTL_MS = 15_000;

export async function getConfig(
  db: ConfigDb | undefined,
  key: string,
  fallback: unknown = {},
): Promise<{ value: unknown; version: number }> {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.fetchedAt < TTL_MS) return { value: hit.value, version: hit.version };
  if (!db) return { value: fallback, version: 0 };
  const row = await db
    .prepare('SELECT value, version FROM admin_config WHERE key = ?')
    .bind(key)
    .first<{ value: string; version: number }>();
  let value = fallback;
  let version = 0;
  if (row) {
    version = Number(row.version ?? 0);
    try {
      value = JSON.parse(row.value);
    } catch {
      value = fallback;
    }
  }
  cache.set(key, { value, version, fetchedAt: Date.now() });
  return { value, version };
}

export async function putConfig(db: ConfigDb, key: string, value: unknown): Promise<{ version: number }> {
  // admin_config.updated_at 在 migrations/0001 是 INTEGER，统一写毫秒时间戳（与 meta/d1 的告警冷却一致）。
  const at = Date.now();
  await db
    .prepare(
      `INSERT INTO admin_config (key, value, version, updated_at) VALUES (?, ?, 1, ?)
       ON CONFLICT(key) DO UPDATE SET
         value = excluded.value,
         version = admin_config.version + 1,
         updated_at = excluded.updated_at`,
    )
    .bind(key, JSON.stringify(value), at)
    .run();
  const row = await db
    .prepare('SELECT version FROM admin_config WHERE key = ?')
    .bind(key)
    .first<{ version: number }>();
  const version = Number(row?.version ?? 1);
  cache.set(key, { value, version, fetchedAt: Date.now() });
  return { version };
}

/** admin PUT 后立即让其它请求读到新配置（主动失效，不等 TTL） */
export function invalidateConfig(key: string): void {
  cache.delete(key);
}
