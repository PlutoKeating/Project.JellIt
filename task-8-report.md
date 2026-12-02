# Task 8 报告：空白环境、备份恢复、删除消费者与无泄漏验收

## 状态

完成。工作树 `/home/pluto/Project.J-nify.edge`，分支 `feature/edge`，基线 `0fe3562`；本轮修复 Task 8 REJECT 项。

## RED

### 首轮 RED

实现前把 `backend/src` 临时还原到 `0fe3562`（保留新增测试），运行：

```text
$ npx vitest run test/edge/blank-env.test.ts test/edge/purge.test.ts test/edge/backup-restore.test.ts test/edge/no-leak.test.ts
Test Files  4 failed (4)
     Tests  9 failed (9)
```

失败覆盖：`exportDump/importDump` 不存在、`listPendingDeletions` 不存在、`restoreAccountObject` 不存在、消费者缺失、Gated 删除测试超时。

### 复审 RED（本轮）

新增/修改测试后、实现前（对 `0fe3562` 源码运行）：

```text
$ npx vitest run test/account-delete.test.ts test/edge/backup-restore.test.ts test/edge/purge.test.ts test/behavior-api.test.ts
Test Files  2 failed | 2 passed (4)
     Tests  5 failed | 50 passed (55)

$ npx vitest run test/edge/purge.test.ts
Test Files  1 failed (1)
     Tests  2 failed | 2 passed (4)
```

失败覆盖：account-purged replay 把 `complete` 降级为 `scheduled`；`markDeleted` 未写 accounts；R2 恢复不查 deleted_subs/barrier；管理员 object restore 路由不存在；`dumpIsEmpty` 被废弃表阻塞；DO dump 无上限保护。复审项覆盖：

- account-purged `complete` 回执被重放降级。
- 没有 scheduled handler/cron。
- `restoreAccountObject` 只被测试调用。
- D1 恢复直接覆盖非空库会撞 `d1_migrations`，并丢墓碑。
- 备份路径落在仓库内。
- fresh DO 没有本地墓碑时 `importDump` 会复活正文。
- 消费者未调用 `markDeleted`。
- 大 DO dump 无上限保护。
- 废弃 DO `deletion_receipts` 会让 `dumpIsEmpty` 误判。

### 集成复审 RED（本轮）

新增测试后、实现前（对 `c01ea4c` 源码运行）：

```text
$ npx vitest run test/edge/purge.test.ts test/edge/backup-restore.test.ts test/behavior-api.test.ts
Test Files  3 failed (3)
     Tests  4 failed | 36 passed (40)

$ npm run test:workers
Test Files  1 failed (1)
     Tests  1 failed | 19 passed (20)
```

失败覆盖：隐私删除/硬删除后 `decisions.reason`、`feedback.comment` 残留且旧 dump 会复活；不存在 `decision_id` 的反馈返回 500；账号清理后 `usage_log` 残留；管理员 restore 对已删除账号返回 400 而不是 410。

### 最终 BLOCKER RED

硬删除 tombstone 测试先写、实现前运行：

```text
$ npx vitest run test/edge/backup-restore.test.ts test/edge/no-leak.test.ts
Test Files  2 failed (2)
     Tests  2 failed | 10 passed (12)
```

失败：旧 dump 导入后硬删除的 item、decision.reason、feedback.comment 全部复活。

## GREEN

```text
$ npm run test:workers
Test Files  1 passed (1)
     Tests  20 passed (20)

$ npx vitest run test/edge/*.test.ts test/behavior-api.test.ts test/account-delete.test.ts
Test Files  6 passed (6)
     Tests  39 passed (39)

$ npm test
Test Files  35 passed (35)
     Tests  305 passed (305)

$ npm run typecheck
> tsc --noEmit
(无错误)

$ bash scripts/verify-replatform.sh
[1/7] edge suites ... 17 passed
[2/7] real workerd ... 20 passed
[3/7] local D1 SQL export/import cycle
D1 export/import OK: 12 tables
[3b/7] D1 non-empty restore keeps tombstones
D1 non-empty restore tombstones OK
[4/7] backend full suite ... 305 passed
[5/7] typecheck ... clean
[6/7] data suite ... pass
[7/7] frontend analyze + test ... pass
verify-replatform: PASS

$ git diff --check
exit 0
```

`test:workers` 里的 `Uncaught ... terminal / item not found / invalid timestamp / cursor too old / account deleted; restore refused` 是负例的预期日志，套件通过。

## 修复内容

### 1. 回执重放不降级

`causally.ts` 的 account-purged upsert 现在只在已有行不是 `account_purged + complete` 时把 state 设为 `scheduled`；已有 complete 保持 complete，`deleted_at` 保持第一次账号清除时间。`account-delete.test.ts` 增加 record → complete → replay 的路由级断言。

### 2. 自动删除消费者

- `src/index.ts` 导出 `scheduled` handler，并在 default export 里同时提供 fetch；`wrangler.toml` 增加 `[triggers] crons = ["*/15 * * * *"]`。
- handler 调用 `consumePendingDeletions`，绑定缺失时只记 warning。
- `DELETION_CONSUMER_READY` 仍默认 `0`；runbook 记录 gate：apply 0005 → 部署 flag 0 → 观察自动消费 → 翻到 1。
- workerd 测试直接调用 scheduled，验证 pending 清空、回执 complete、accounts 标记 deleted。

### 3. R2 恢复走管理接口

- `restoreAccountObject` 现在同时检查：live `object_index`、sha256/size、无 `deleted_subs`、无删除 barrier。
- 新增 `POST /admin/api/accounts/:userId/objects/restore`，请求 `{key, content_base64, content_type}`；返回 `{restored,key}`。
- runbook 删除 `wrangler r2 object put` 的用户 payload 用法，全部改走该接口；临时文件用 `mktemp` + `trap` 清理。

### 4. D1 恢复可执行且不丢墓碑

- runbook 改为：新 D1 数据库 + 临时切换 `database_id`；先导出当前 tombstone 表，合并为 `INSERT OR REPLACE` 后与备份 SQL 一起导入空库。避免 `d1_migrations.id` 冲突。
- `scripts/verify-replatform.sh` 增加本地 D1 export/import 和“非空目标恢复后合并 tombstone”检查，`deleted_subs/deletion_receipts/pending_deletions` 各保留 1 行。
- edge test 也覆盖同一合并路径。

### 5. 备份出仓库

runbook 使用 `$HOME/jellit-backup/<timestamp>`，`umask 077` + `chmod 700`，并为 DO/R2 建子目录；不再写 `../backup`。

### 6. fresh DO 的 D1 删除账本检查

`UserHub.importDump` 在导入前用 DO id 名取 `sub`，查 `deleted_subs` 与 `deletion_receipts`；任一存在即 410。fresh DO 没有本地墓碑也不能绕过。workerd 测试：源 dump → 目标 sub 有 D1 tombstone → restore 被拒且 items 为 0。

### 7. 消费者调用 markDeleted

清理成功、DO 零行校验后调用 `markDeleted`（幂等），再推进回执与 barrier。edge/purge 与 scheduled workerd 测试断言 `accounts.status=deleted`。

### 8. verify script 增强

`scripts/verify-replatform.sh` 现在运行：edge suites、真实 workerd、本地 D1 export/import、非空 D1 tombstone 合并、backend 全量、typecheck、data 测试/typecheck、frontend analyze/test。

### 9. DO dump 上限

`exportDump` 有 24 MiB 硬保护（RPC 上限 32 MiB），超过时抛明确错误，不返回截断备份。runbook 记录限制与大账号分批方案；edge test 用低阈值验证报错。

### 10. 废弃 DO deletion_receipts

`dumpIsEmpty` 跳过废弃 `deletion_receipts`，不再让旧 DO 残留 receipt_hash 阻止“用户数据已清空”判定；`deleteAllData` 仍不删除该表。测试覆盖。

### LOW

- blank-env 检查 `behavior_cursors` 默认 `{head:0,oldest:1}`。
- R2 恢复测试覆盖 content-type、软删索引、deleted_subs、barrier。
- 管理 dump/restore/object restore 均有 401 + 200 测试。
- runbook 临时目录清理与嵌套目录创建写明。

### 集成复审修复（G6 等）

- 隐私删除、用户硬删除、`enforceHandoffTombstones`（备份导入）都会在同一事务删除该事项的 `decisions`（含 reason/effect_metrics）与关联 `feedback`（含 comment）；旧 dump 不能复活自由文本。
- `recordFeedback` 先校验 `decision_id` 父行，不存在返回 404，不再让 SQLite 外键错误变成 500。
- 删除消费者在清理成功后 `purgeUsageLog` 删除该 `sub_hash` 的 `usage_log` 行，再 `markDeleted`。
- `deleteItem` 在事务内写 `item_deleted:<item_id>`（只含 `deleted_at`）；`importDump` 收集本地 item 墓碑，导入后删除对应 item 并清 decisions/feedback 自由文本，保留墓碑。`deleteAllData` 清 meta 时一并清除；fresh DO 仍无历史硬删除保护（需 D1 跨 DO 账本，已在 runbook/ARCHITECTURE 标明）。
- 管理员 restore 使用可序列化 status + name 映射；已删除账号返回 410，不再被 `instanceof DomainError` 误判成 400。
- API/ARCHITECTURE/bindings/HANDOVER 更新：附件与导出、admin meta/consume/dump/restore/object-restore、`pending_deletions` 临时保留原始 `sub`、0005 迁移、cron/flags gate；新增 `docs/contracts/README.md` 说明 `parked/cancelled` 与 `deferred` 的词表。

## 风险与未覆盖


- 生产 cron 实际触发、CausallyID 平台注册与 D1 迁移仍属于人工部署前置；本地 workerd 不等于生产演练。
- 管理员 dump/restore/object restore 会接触完整用户数据；必须使用管理员会话并落在受控存储。
- 24 MiB 上限下的大账号需要按表/分批导出；当前没有自动分页 dump。
- R2 恢复仍是逐对象管理接口调用，没有批量恢复 API。
- D1 恢复推荐新库切换绑定；旧库 merge 路径需要人工确认 `INSERT OR REPLACE` 合并脚本，自动化仅覆盖 tombstone 保留。
- **远程 D1 状态**：2026-12-03 核对生产 D1 为空、尚无已应用迁移（`0000–0005` 未应用）；本任务没有改动远程数据库，部署前仍需维护者先 apply。
