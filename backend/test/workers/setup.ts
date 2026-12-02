// 在真实 Miniflare D1 上应用 migrations/0000..0002（由 vitest.workers.config.ts 读入并绑定）。
// applyD1Migrations 记录 d1_migrations，重复执行不会重复建表。
import { applyD1Migrations, env } from 'cloudflare:test';

type Migration = { name: string; queries: string[] };

const bindings = env as unknown as { TEST_MIGRATIONS?: Migration[]; DB: D1Database };
const migrations = bindings.TEST_MIGRATIONS;
if (!migrations) throw new Error('TEST_MIGRATIONS binding missing');

await applyD1Migrations(bindings.DB, migrations);
