#!/usr/bin/env bash
# JellIt edge replatform 验收：空白环境、备份恢复、删除消费者、无泄漏、真实 workerd。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT/backend"

echo "[1/5] edge suites（空白环境 / 删除消费者 / 备份恢复 / 无泄漏 / 本地 export-import-purge 循环）"
npx vitest run \
  test/edge/blank-env.test.ts \
  test/edge/purge.test.ts \
  test/edge/backup-restore.test.ts \
  test/edge/no-leak.test.ts

echo "[2/5] real workerd（真实 DO/D1/R2 + 删除消费者 + export/import）"
npm run test:workers

echo "[3/5] local D1 SQL export/import cycle"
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

echo "[4/5] backend full suite"
npm test

echo "[5/5] typecheck"
npm run typecheck

echo "verify-replatform: PASS"
