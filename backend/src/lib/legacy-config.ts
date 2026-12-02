// LEGACY（Task 6 退役旧数据服务时一并删除）：
// 把 jnify-data 的 system_config 一次性导入 D1 admin_config。
// 只导入运行配置 llm / alerts / agent_docs；dry_run 只报告，重复执行按值比较跳过，不递增 version。
import { restGet, type Db } from '../db';
import { canonical } from '../do/tx';
import { getConfig, invalidateConfig, putConfig, type ConfigDb } from './config-store';

export const BACKFILL_CONFIG_KEYS = ['llm', 'alerts', 'agent_docs'] as const;
type BackfillKey = (typeof BACKFILL_CONFIG_KEYS)[number];

export interface BackfillEntry {
  key: string;
  version: number | null;
  action: 'written' | 'would_write';
}

export interface BackfillReport {
  dry_run: boolean;
  keys: string[];
  imported: BackfillEntry[];
  skipped: { key: string; reason: 'unchanged' }[];
  missing: string[];
}

function isBackfillKey(key: string): key is BackfillKey {
  return (BACKFILL_CONFIG_KEYS as readonly string[]).includes(key);
}

function legacyValueOf(key: string, raw: unknown): unknown {
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(`legacy system_config.${key} is not valid JSON`);
  }
}

/**
 * 读 jnify-data system_config → 写 D1 admin_config。
 * 值相同则跳过（幂等）；dry_run 不写库。返回值可直接作为 admin API 响应。
 */
export async function backfillAdminConfig(
  db: ConfigDb,
  legacy: Db,
  options: { dryRun?: boolean; keys?: string[] } = {},
): Promise<BackfillReport> {
  const requested = options.keys?.length ? options.keys : [...BACKFILL_CONFIG_KEYS];
  const keys = requested.filter(isBackfillKey);
  if (!keys.length) throw new Error('no supported config keys requested');

  const rows = await restGet<{ key: string; value: unknown; version?: number }>(legacy, 'system_config', {
    select: 'key,value,version',
    params: { key: `in.(${keys.join(',')})` },
  });
  const byKey = new Map(rows.map((row) => [row.key, row]));

  const imported: BackfillEntry[] = [];
  const skipped: { key: string; reason: 'unchanged' }[] = [];
  const missing: string[] = [];

  for (const key of keys) {
    const row = byKey.get(key);
    if (!row) {
      missing.push(key);
      continue;
    }
    const legacyValue = legacyValueOf(key, row.value);
    const current = await getConfig(db, key, null);
    if (current.version > 0 && canonical(current.value) === canonical(legacyValue)) {
      skipped.push({ key, reason: 'unchanged' });
      continue;
    }
    if (options.dryRun === true) {
      imported.push({ key, version: row.version ?? null, action: 'would_write' });
      continue;
    }
    const { version } = await putConfig(db, key, legacyValue);
    invalidateConfig(key);
    imported.push({ key, version, action: 'written' });
  }

  return { dry_run: options.dryRun === true, keys: [...keys], imported, skipped, missing };
}
