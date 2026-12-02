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
- 账号删除后的 `deleted_subs` 是访问阻断来源；恢复不得删除它。

## 1. 备份顺序

先冻结写入（维护窗口或临时停流），再按 D1 → DO → R2 顺序备份。

### 1.1 D1 SQL 导出

```bash
cd backend
mkdir -p ../backup
npx wrangler d1 export jellit --remote --output ../backup/d1-$(date +%Y%m%dT%H%M%SZ).sql --skip-confirmation
```

本地演练可把 `--remote` 换成 `--local`。

### 1.2 每用户 DO 转储

DO 转储通过管理员会话调用维护路由；`<SUB>` 是 CausallyID 的原始 `sub`，只在本机命令里出现。

```bash
curl -sS -X POST \
  -H "Cookie: jnify_admin=<ADMIN_COOKIE>" \
  "https://jellit.plutokeating.beer/admin/api/accounts/<SUB>/dump" \
  -o ../backup/do-<SUB_HASH>.json
```

转储包含 `items`、`behavior_events`、`behavior_aggregates`、`behavior_cursors`、`meta`（含 `handoff.*` 绑定与墓碑）等全部领域表。它是用户数据，按敏感文件保管。

### 1.3 R2 清单与对象

用该账号的访问令牌取得清单（只列 D1 `object_index` 中存活的对象，不内联正文）：

```bash
curl -sS -X POST \
  -H "Authorization: Bearer <USER_JWT>" \
  "https://jellit.plutokeating.beer/v1/me/export" \
  -o ../backup/r2-manifest-<SUB_HASH>.json
```

按清单逐键下载对象到受控目录：

```bash
npx wrangler r2 object get jellit-objects/<OBJECT_KEY> --remote --file ../backup/r2/<OBJECT_KEY>
```

## 2. 恢复顺序

顺序固定：D1 → DO → R2 → 校验。R2 只恢复 `object_index` 中 `deleted_at IS NULL` 的键。

### 2.1 恢复 D1

```bash
cd backend
npx wrangler d1 execute jellit --remote --file ../backup/d1-<TIMESTAMP>.sql
```

### 2.2 恢复 DO

```bash
curl -sS -X POST \
  -H "Cookie: jnify_admin=<ADMIN_COOKIE>" \
  -H "Content-Type: application/json" \
  --data-binary @../backup/do-<SUB_HASH>.json \
  "https://jellit.plutokeating.beer/admin/api/accounts/<SUB>/restore"
```

`importDump` 会在同一事务内重建全部表并保留当前 DO 已有的 `handoff` 墓碑，旧备份不会复活已隐私删除的正文。

### 2.3 只恢复存活 R2 对象

先确认索引行仍存活（`deleted_at` 为空），再上传：

```bash
npx wrangler d1 execute jellit --remote --command \
  "SELECT object_key FROM object_index WHERE sub_hash = '<SUB_HASH>' AND deleted_at IS NULL ORDER BY object_key"
```

对每个返回的键：

```bash
npx wrangler r2 object put jellit-objects/<OBJECT_KEY> \
  --remote --file ../backup/r2/<OBJECT_KEY> --content-type application/octet-stream
```

不要恢复已软删或不在清单里的键；对象内容必须与 `object_index.sha256` 一致（可用 `sha256sum` 核对）。

## 3. 校验

```bash
# D1 迁移与删除墓碑
cd backend
npx wrangler d1 migrations list jellit --remote
npx wrangler d1 execute jellit --remote --command \
  "SELECT count(*) FROM object_index WHERE sub_hash = '<SUB_HASH>'"

# DO 回读（管理员会话）
curl -sS -X POST \
  -H "Cookie: jnify_admin=<ADMIN_COOKIE>" \
  "https://jellit.plutokeating.beer/admin/api/accounts/<SUB>/dump" \
  -o /tmp/do-after-restore.json
```

预期：

- DO 转储中 `behavior_cursors` 与 `behavior_aggregates` 的 cursor/revision 与备份一致。
- 隐私删除过的来源只有 `handoff` 墓碑，没有标题/正文。
- R2 对象数与 `object_index` 存活行数一致。
- 已账号删除的 `sub` 仍由 `deleted_subs` 阻断访问（410），不要为了“恢复”清掉墓碑。

## 4. 删除消费者

账号删除事件由 CausallyID 推送到 `/api/auth/events`，先写 `pending_deletions` 与 `deletion_receipts(state=scheduled)`。
管理员会话触发消费者：

```bash
curl -sS -X POST \
  -H "Cookie: jnify_admin=<ADMIN_COOKIE>" \
  "https://jellit.plutokeating.beer/admin/api/deletions/consume"
```

消费者顺序：设置/确认 barrier → 清 DO 领域表 → D1 索引 → R2 对象（重复到键集稳定）→ 校验 DO 为空
→ 回执 `state=complete` → 清除匹配 token 的 barrier → 删除 `pending_deletions` 行。
失败时保留 pending 与 `state=scheduled`，barrier 保持，上传继续被拒绝；修复后重试即可。
回执 capability 在 `GET /v1/behavior/deletion/<SUB_HASH>`，不需要访问令牌。

## 5. 回滚

1. 保留现场：不要删除 `deleted_subs`、`pending_deletions`、`deletion_receipts`。
2. 用备份的 D1 SQL 恢复到上一个时间点（先导出当前状态）。
3. 用对应的 DO 转储恢复同一 `sub`；R2 只补回存活索引键。
4. 若迁移或 Worker 版本导致恢复失败，回退到上一版 Worker（旧 `data/` 服务仍只读保留），不要删除生产数据。
5. 回滚完成后重新跑 `scripts/verify-replatform.sh`（本地）与只读生产冒烟。

## 6. 禁止事项

- 不把 D1 导出、DO 转储、R2 对象或附件正文贴到 issue、聊天或日志。
- 不用 `wrangler r2 object list` 猜孤儿对象；R2 枚举只以 D1 `object_index` 为准。
- 不在恢复流程中清 `deleted_subs`，也不把 `state=complete` 当成“可以恢复账号数据”。
- 不在未确认备份完整性时执行 `DELETE /v1/me/data` 或生产迁移。
