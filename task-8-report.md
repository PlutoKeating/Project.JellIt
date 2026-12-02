# Task 8 报告：空白环境、备份恢复、删除消费者与无泄漏验收

## 状态

完成。工作树 `/home/pluto/Project.J-nify.edge`，分支 `feature/edge`，基线 `bf86880`。

## RED

实现前把 `backend/src` 临时还原到 `bf86880`（保留新增测试），运行：

```text
$ npx vitest run test/edge/blank-env.test.ts test/edge/purge.test.ts test/edge/backup-restore.test.ts test/edge/no-leak.test.ts
Test Files  4 failed (4)
     Tests  9 failed (9)
```

失败覆盖：

- `hub.exportDump is not a function` / `importDump` 不存在。
- `listPendingDeletions is not a function`（删除消费者不存在）。
- `restoreAccountObject` 不存在，R2 恢复无法按 live index 限制。
- 空白环境的 DO/D1/R2 备份/恢复链路不存在。
- Gated 删除测试超时，因为消费者没有 barrier/清理流程。

之后恢复实现并修到 GREEN。

## GREEN

```text
$ npm run test:workers
Test Files  1 passed (1)
     Tests  17 passed (17)

$ npx vitest run test/edge/purge.test.ts test/edge/backup-restore.test.ts test/edge/blank-env.test.ts test/edge/no-leak.test.ts
Test Files  4 passed (4)
     Tests  9 passed (9)

$ npm test
Test Files  35 passed (35)
     Tests  295 passed (295)

$ npm run typecheck
> tsc --noEmit
(无错误)

$ bash scripts/verify-replatform.sh
[1/5] edge suites ... 9 passed
[2/5] real workerd ... 17 passed
[3/5] local D1 SQL export/import cycle
D1 export/import OK: 12 tables
[4/5] backend full suite ... 295 passed
[5/5] typecheck ... clean
verify-replatform: PASS

$ git diff --check
exit 0
```

`test:workers` 里的 `Uncaught ... terminal / item not found / invalid timestamp / cursor too old` 是既有负例的预期日志，套件通过。

## 实现

### 删除消费者

`backend/src/services/deletion-consumer.ts`：

- 读取 `pending_deletions` 未完成行。
- 顺序：`beginAccountDeletion`（写/确认 barrier）→ DO `deleteAllData()` → D1 `deleteIndexes` / `deleteAccountObjects` 循环到键集稳定并 `purgeObjectIndexes` → 校验 DO dump 为空 → `deletion_receipts.state=complete` → 清理 matching token 的 barrier → 删除 pending 行。
- barrier 在 complete 之前保持，清理期间上传继续 409；失败保留 pending 与 `scheduled`，barrier 标记 failed。
- 回执缺失时消费者失败，不会静默完成。
- 管理员入口：`POST /admin/api/deletions/consume`。
- 重放事件重建 pending；消费者再次运行幂等，不刷新第一次 account-purged 的 `deleted_at`（account-delete 测试断言）。

### 备份/恢复

- `backend/src/do/dump.ts`：`exportDump()` 导出全部领域表（含 `meta` 的 `handoff.*` 绑定、用户编辑所有权和墓碑）；`importDump()` 在同一事务内重建表。
- 导入前读取当前 DO 的 handoff 墓碑，导入后重新压回；旧备份不会复活已隐私删除的正文。没有墓碑的普通数据仍完整恢复。
- DO `exportDump`/`importDump` 已暴露到 `UserStore`、`UserHub`、`UserData`；管理员入口 `POST /admin/api/accounts/:userId/dump|restore`。
- D1 用 `wrangler d1 export/execute`；`scripts/verify-replatform.sh` 在本地执行一次 D1 export → 内存 SQLite import 的循环。
- R2 `restoreAccountObject` 只对 `object_index.deleted_at IS NULL` 且 sha256/size 匹配的对象写入桶；软删/不存在索引返回 `restored:false`。

### 空白环境与无泄漏

- `test/edge/blank-env.test.ts`：全新 DO/D1/R2 计数为 0，`/v1/items` 用真实 CausallyID 形状令牌返回空数组；无效 `secevent.jwt` 被 400 拒绝且不写删除任务。
- `test/edge/no-leak.test.ts`：事项、附件正文、profile、handoff 标题哨兵不进入 D1 行、R2 manifest 或日志；账号清理后 DO dump 不含哨兵；隐私删除后导出不含被擦除标题。
- `test/fixtures/secevent.jwt`：结构合法但签名无效的测试夹具，只用于拒绝路径。

### 文档

- `docs/ARCHITECTURE.md`：删除消费者顺序、备份恢复、管理员入口。
- `docs/runbooks/restore.md`：D1/DO/R2 备份、恢复顺序、校验、删除消费者、回滚与禁止事项。
- `scripts/verify-replatform.sh`：edge suites → workerd → D1 SQL export/import → full suite → typecheck。

## 风险与未覆盖

- 删除消费者目前由管理员路由或运维调度触发，未在 `wrangler.toml` 增加 cron；生产启用 `DELETION_CONSUMER_READY=1` 前需要明确调度方式。
- D1 迁移 `0005_deletion_receipts.sql` 已在本地验证，生产仍须维护者先 apply 再 deploy。
- 管理员 dump/restore 会返回完整用户数据；必须由管理员会话调用并落在受控存储，不能写日志或 issue。
- DO dump 对**存活**用户按设计包含正文（这是备份内容）；无泄漏验收针对 D1、R2 manifest、日志和**擦除后**的 dump。R2 对象正文只在受控备份目录出现。
- R2 恢复目前是逐键手动上传（runbook 命令）；没有批量恢复 API，避免误把旧对象写回已删除索引。
- `npm run test:workers` 是本地 Miniflare/workerd，不等于生产 D1/R2 绑定或真实删除事件已演练；平台注册与生产迁移仍是人工前置。
