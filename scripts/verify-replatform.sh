#!/usr/bin/env bash
# JellIt edge replatform 验收：空白环境、备份恢复、删除消费者、无泄漏、真实 workerd。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# 避免 /tmp 配额导致 Flutter 编译器复制 dill 失败；缓存放用户目录。
export TMPDIR="${HOME}/.cache/jellit-verify-tmp"
mkdir -p "$TMPDIR"
cd "$ROOT/backend"

echo "[1/7] edge suites（空白环境 / 删除消费者 / 备份恢复 / 无泄漏 / 本地 export-import-purge 循环）"
npx vitest run \
  test/edge/blank-env.test.ts \
  test/edge/purge.test.ts \
  test/edge/backup-restore.test.ts \
  test/edge/no-leak.test.ts

echo "[2/7] real workerd（真实 DO/D1/R2 + 删除消费者 + export/import）"
npm run test:workers

echo "[3/7] local D1 SQL export/import cycle"
TMP_DIR="$(mktemp -d)"
npx wrangler d1 migrations apply jellit --local >/dev/null
npx wrangler d1 export jellit --local --output "$TMP_DIR/d1.sql" --skip-confirmation >/dev/null
D1_SQL="$TMP_DIR/d1.sql" node --input-type=module <<'NODE'
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
const db = new DatabaseSync(':memory:');
db.exec(readFileSync(process.env.D1_SQL, 'utf8'));
const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row) => row.name);
for (const required of ['deletion_receipts', 'object_index', 'pending_deletions']) {
  if (!tables.includes(required)) throw new Error('missing table: ' + required);
}
console.log(`D1 export/import OK: ${tables.length} tables`);
db.close();
NODE
rm -rf "$TMP_DIR"

echo "[3b/7] D1 non-empty restore keeps tombstones"
node --input-type=module <<'NODE'
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
const migrations = readdirSync('migrations').filter((name) => name.endsWith('.sql')).sort();
const apply = (db) => {
  for (const name of migrations) db.exec(readFileSync(`migrations/${name}`, 'utf8'));
};
const hash = 'a'.repeat(64);
const now = Date.now();
const source = new DatabaseSync(':memory:');
apply(source);
source.prepare('INSERT INTO deleted_subs (sub_hash, deleted_at) VALUES (?, ?)').run(hash, now);
source.prepare("INSERT INTO deletion_receipts (sub_hash, deleted_at, kind, version, state) VALUES (?, ?, 'account_purged', 1, 'complete')").run(hash, now);
source.prepare("INSERT INTO pending_deletions (sub_hash, sub, jti, state, created_at) VALUES (?, 'sub', 'jti', 'pending', ?)").run(hash, now);

const target = new DatabaseSync(':memory:');
apply(target);
target.prepare('INSERT INTO object_index (sub_hash, object_key, kind, bytes, sha256, created_at) VALUES (?, ?, ?, 1, ?, ?)')
  .run(hash, `u/${hash}/attachments/x`, 'attachments', 'b'.repeat(64), now);
for (const table of ['deleted_subs', 'deletion_receipts', 'pending_deletions']) {
  const cols = source.prepare(`PRAGMA table_info("${table}")`).all().map((row) => row.name);
  for (const row of source.prepare(`SELECT * FROM "${table}"`).all()) {
    target.prepare(`INSERT OR REPLACE INTO "${table}" (${cols.map((col) => `"${col}"`).join(',')}) VALUES (${cols.map(() => '?').join(',')})`)
      .run(...cols.map((col) => row[col]));
  }
}
const count = (table) => Number(target.prepare(`SELECT count(*) AS n FROM ${table}`).get().n);
for (const table of ['object_index', 'deleted_subs', 'deletion_receipts', 'pending_deletions']) {
  if (count(table) !== 1) throw new Error(`D1 restore lost rows: ${table}`);
}
console.log('D1 non-empty restore tombstones OK');
source.close();
target.close();
NODE

echo "[4/7] backend full suite"
npm test

echo "[5/7] typecheck"
npm run typecheck

echo "[6/7] data suite"
(
  cd "$ROOT/data"
  npm test
  npm run typecheck
)

echo "[7/7] frontend analyze + test"
(
  cd "$ROOT/frontend"
  flutter analyze
  flutter test
)

echo "verify-replatform: PASS"
