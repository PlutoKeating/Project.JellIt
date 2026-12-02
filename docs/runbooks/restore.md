# JellIt 备份与恢复 Runbook

本流程只操作 JellIt 新数据面：Worker + 每用户 Durable Object（`USER_HUB`）+ D1（`jellit`）+ R2（`jellit-objects`）。
不读取旧 Node `data/` 服务，也不迁移旧数据。所有命令在仓库根目录执行，`<...>` 由操作者替换；不要把令牌或 cookie 写进仓库。

## 0. 前置检查

```bash
cd backend
npx wrangler d1 migrations list jellit --remote
npm run typecheck
```

- D1 迁移必须已应用到最新（当前包含 `0005_deletion_receipts.sql`）。
- `USER_HUB`、`DB`、`JELLIT_OBJECTS` 三个绑定存在；缺任何一个时 Worker 会失败关闭，不要继续恢复。
- `deleted_subs` / `deletion_receipts` 是删除事实；恢复不得删除或降级它们。

## 1. 备份（仓库外，0700）

```bash
umask 077
BACKUP="$HOME/jellit-backup/$(date +%Y%m%dT%H%M%SZ)"
mkdir -p "$BACKUP/do" "$BACKUP/r2"
chmod 700 "$BACKUP"
cd backend
```

`$HOME/jellit-backup/` 不在仓库内，不要改成 `./backup`。

### 1.1 D1 SQL 导出

```bash
npx wrangler d1 export jellit --remote --output "$BACKUP/d1.sql" --skip-confirmation
```

### 1.2 当前删除账本（恢复时重新应用）

```bash
npx wrangler d1 export jellit --remote \
  --table deleted_subs --table deletion_receipts --table pending_deletions \
  --no-schema --output "$BACKUP/tombstones.sql" --skip-confirmation
```

### 1.3 每用户 DO 转储

`<SUB>` 是 CausallyID 原始 `sub`，只在管理员命令里出现。

```bash
curl -sS -X POST \
  -H "Cookie: jnify_admin=<ADMIN_COOKIE>" \
  "https://jellit.plutokeating.beer/admin/api/accounts/<SUB>/dump" \
  -o "$BACKUP/do/<SUB_HASH>.json"
```

DO 转储包含 `meta` 里的 `handoff.*` 绑定、用户编辑所有权与墓碑，也包含用户正文；按敏感文件保管。

> Durable Object RPC 有 32 MiB 上限；Worker 对 `exportDump` 设置 24 MiB 硬保护，超过时明确报错而不是返回截断备份。大账号需要按表/分批导出（或先清理无用附件对象），不要把错误当成功。

### 1.4 R2 清单与对象

```bash
curl -sS -X POST \
  -H "Authorization: Bearer <USER_JWT>" \
  "https://jellit.plutokeating.beer/v1/me/export" \
  -o "$BACKUP/r2/manifest-<SUB_HASH>.json"
```

只下载清单中的键（清单本身来自存活 `object_index` 行）：

```bash
jq -r '.objects[].key' "$BACKUP/r2/manifest-<SUB_HASH>.json" | while read -r key; do
  mkdir -p "$BACKUP/r2/$(dirname "$key")"
  npx wrangler r2 object get "jellit-objects/$key" --remote --file "$BACKUP/r2/$key"
done
```

## 2. 恢复（推荐：新 D1 数据库 + 切换绑定）

顺序固定：D1 → DO → R2 → 校验。不要用 `wrangler d1 execute --file` 直接覆盖非空旧库：导出 SQL 含 `d1_migrations`，会撞主键。

### 2.1 建新 D1 并合并删除账本

```bash
cd backend
npx wrangler d1 create jellit-restore
# 记下输出的 database_id，并把 wrangler.toml 的 DB binding 临时改到新 id。
```

把备份与**当前**删除账本合并成一个恢复 SQL；`INSERT OR REPLACE` 保证不会因重复墓碑失败：

```bash
sed 's/INSERT INTO/INSERT OR REPLACE INTO/g' "$BACKUP/tombstones.sql" > "$BACKUP/tombstones-merge.sql"
cat "$BACKUP/d1.sql" "$BACKUP/tombstones-merge.sql" > "$BACKUP/d1-restore.sql"
npx wrangler d1 execute jellit --remote --file "$BACKUP/d1-restore.sql"
```

新库为空，`d1-restore.sql` 自带 schema、数据、`d1_migrations` 与最新墓碑。

### 2.2 恢复 DO

```bash
curl -sS -X POST \
  -H "Cookie: jnify_admin=<ADMIN_COOKIE>" \
  -H "Content-Type: application/json" \
  --data-binary @"$BACKUP/do/<SUB_HASH>.json" \
  "https://jellit.plutokeating.beer/admin/api/accounts/<SUB>/restore"
```

`importDump` 会先查 D1 `deleted_subs` / `deletion_receipts`；已删除账号拒绝恢复。它还会保留目标 DO 已有的 handoff 墓碑与 `item_deleted:*` 硬删除墓碑，旧备份不会复活已删除正文/理由/评论。

> 限制：fresh DO 没有本地 `item_deleted:*` 墓碑，无法凭旧备份判断历史上是否被硬删除；这类恢复只允许管理员受控执行，未来需要 D1 跨 DO 删除账本补齐，不能宣称 fresh-DO 已具备硬删除保护。

### 2.3 只恢复存活 R2 对象（走管理接口）

管理接口会检查：索引行存活、`deleted_subs` 不存在、无删除 barrier、sha256/size 匹配。**不要**对用户 payload 直接用 `wrangler r2 object put`。

```bash
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
jq -r '.objects[].key' "$BACKUP/r2/manifest-<SUB_HASH>.json" | while read -r key; do
  base64 -w0 "$BACKUP/r2/$key" > "$TMP/body.b64"
  jq -n --arg key "$key" --rawfile b64 "$TMP/body.b64" \
    '{key:$key, content_base64:$b64, content_type:"application/octet-stream"}' > "$TMP/request.json"
  curl -sS -X POST \
    -H "Cookie: jnify_admin=<ADMIN_COOKIE>" \
    -H "Content-Type: application/json" \
    --data-binary @"$TMP/request.json" \
    "https://jellit.plutokeating.beer/admin/api/accounts/<SUB>/objects/restore"
done
```

接口返回 `{restored:true}` 才写入；`{restored:false}` 表示索引已软删/不存在，保持不恢复。

### 2.4 切换绑定并部署

确认新库数据与墓碑齐全后，把 `wrangler.toml` 的 `database_id` 指向新库并部署 Worker；旧库保留用于回滚。

## 3. 校验

```bash
cd backend
npx wrangler d1 migrations list jellit --remote
npx wrangler d1 execute jellit --remote --command \
  "SELECT count(*) FROM object_index WHERE sub_hash = '<SUB_HASH>' AND deleted_at IS NULL"
npx wrangler d1 execute jellit --remote --command \
  "SELECT state, kind FROM deletion_receipts WHERE sub_hash = '<SUB_HASH>'"
```

预期：

- `behavior_cursors` / `behavior_aggregates` 的 cursor/revision 与备份一致。
- 删除账本仍存在；已删除 `sub` 的请求仍是 410，不要为了“恢复”清掉 `deleted_subs`。
- R2 对象数与 `object_index` 存活行数一致，且只能通过管理恢复接口写回。
- DO 中隐私删除的来源只有墓碑，没有标题/正文。

## 4. 删除消费者

账号删除事件由 CausallyID 推送到 `/api/auth/events`，先写 `pending_deletions` 与 `deletion_receipts(state=scheduled)`。Worker 的 `scheduled` handler 每 15 分钟自动消费；也可手动触发：

```bash
curl -sS -X POST \
  -H "Cookie: jnify_admin=<ADMIN_COOKIE>" \
  "https://jellit.plutokeating.beer/admin/api/deletions/consume"
```

消费者顺序：barrier → DO 领域表 → D1 索引 → R2 对象（重复到键集稳定）→ DO 为空校验 → `markDeleted` → 回执 `state=complete` → 清除 matching token 的 barrier → 删除 pending 行。失败保持 pending 与 `scheduled`。回执 capability：`GET /v1/behavior/deletion/<SUB_HASH>`。

生产 gate：

1. 先 apply `0005_deletion_receipts.sql`。
2. 部署时保持 `DELETION_CONSUMER_READY=0`。
3. 观察 cron 自动消费：`pending_deletions` 减少、回执 `complete`、上传在 barrier 期间仍被拒绝。
4. 验证后再把 `DELETION_CONSUMER_READY` 改为 `1`，让 RISC 回调开始返回 202。

## 5. 回滚

1. 保留现场：不要删除 `deleted_subs`、`pending_deletions`、`deletion_receipts`。
2. 把 `wrangler.toml` 的 `database_id` 指回旧 D1；旧库未被覆盖。
3. 用对应的 DO 转储恢复同一 `sub`；R2 只补回存活索引键。
4. 若迁移或 Worker 版本导致恢复失败，回退到上一版 Worker（旧 `data/` 服务仍只读保留），不要删除生产数据。
5. 回滚后重跑 `scripts/verify-replatform.sh` 与只读生产冒烟。

## 6. 禁止事项

- 不把 D1 导出、DO 转储、R2 对象或附件正文贴到 issue、聊天或日志。
- 不把备份写进仓库；使用 `$HOME/jellit-backup/` 并保持 0700。
- 不用 `wrangler r2 object list` 猜孤儿对象，也不直接用 `wrangler r2 object put` 写用户 payload。
- 不在恢复流程中清 `deleted_subs`、降级 `deletion_receipts`，或把 `state=complete` 当成“可以恢复账号数据”。
- 不在未确认备份完整性时执行 `DELETE /v1/me/data` 或生产迁移。
