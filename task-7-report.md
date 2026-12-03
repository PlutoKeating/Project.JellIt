# Task 7 报告：行为与行动合同在新数据面实现

## 状态

完成。工作树 `/home/pluto/Project.JellIt.edge`，分支 `feature/edge`，基线 `3d067ab`，首版 `f06306d`，二轮复审 `e00da02`；本轮修复 re-review blockers。

## RED

### 首版 RED

首轮 `npx vitest run test/behavior-api.test.ts test/contracts.test.ts` 失败：

- `behavior-api.test.ts`：`ReferenceError: afterAll is not defined`（测试文件导入遗漏，已修正）。
- `contracts.test.ts`：`Error: Cannot find module '../src/do/behavior' imported from .../test/contracts.test.ts`。
- 两个套件均 `0 test`，实现模块尚不存在。

### 二轮复审 RED（REJECT）

更新测试后、实现前（对 `e00da02` 源码运行）：

```text
$ npx vitest run test/behavior-api.test.ts test/contracts.test.ts test/account-delete.test.ts
Test Files  2 failed | 1 passed (3)
     Tests  6 failed | 43 passed (49)
```

失败集合覆盖：

- 隐私删除使用相同/更旧 `source_revision` 被 `appendEvent` 单调检查拒绝为 409。
- 隐私删除后的 `restoreItem` 会把事项与标题复活。
- `DELETE /v1/me/data` 回执没有 `state`；失败清理仍返回 200，无法区分 scheduled/complete。
- `user_data_delete` 后再 account-purged，回执仍是旧 kind/时间。

### 首轮复审 RED

```text
$ npx vitest run test/behavior-api.test.ts test/contracts.test.ts
Test Files  2 failed (2)
     Tests  11 failed | 15 passed (26)
```

覆盖：读 scope 可写；删除回执仍是 DO 行；`item.updated` 带标题；category 不更新；无 `/v1/handoffs/delete`；夹具未声明新规则。

## GREEN

```text
$ npx vitest run test/behavior-api.test.ts test/contracts.test.ts test/d1-index.test.ts
Test Files  3 passed (3)
     Tests  69 passed (69)

$ npm run test:workers
Test Files  1 passed (1)
     Tests  15 passed (15)

$ npm test
Test Files  31 passed (31)
     Tests  286 passed (286)

$ npm run typecheck
> tsc --noEmit
(无错误)

$ git diff --check
exit 0
```

`test:workers` 输出里的 `Uncaught ... terminal / item not found / invalid timestamp / cursor too old` 是负例经真实 DO RPC 产生的预期日志，测试结论为通过。

## 合同决策

### `docs/contracts/jellit.behavior.v1.json`

- `schema_version = jellit.behavior.v1`。
- 事件冻结字段：`schema_version, event_id, cursor, aggregate_type, aggregate_id, kind, authority, revision, occurred_at, recorded_at, source, scope, payload, tombstone`。
- 墓碑冻结字段只保留：`schema_version, event_id, cursor, aggregate_type, aggregate_id, kind, revision, occurred_at, recorded_at, tombstone`；不返回 `authority/source/scope/payload`。
- 来源统一投影为 `source_product / source_item_id / source_revision`，不暴露 `accountId`、`upstream` 或 issuer。
- 快照固定 `generation = head_cursor`；只返回当前事项的 `item_id/status/revision/updated_at/due_at/muted/source`，不含标题/正文。
- 游标边界：缺 `after`/非法 → 400；`after > head_cursor` → 409；`after < oldest_cursor - 1` → 410。`limit` 默认 100、上限 500。
- 行为事件默认禁止 `title/raw_text/chat_text/memory_content/agent_memories/comment/content/text`。
- `item.updated` 只带 `item_id`、`changed_fields` 与安全状态（`status/due_at/category/...`），不复制标题、正文或用户输入内容。
- 投递回执 `authority = delivery_receipt`，响应固定 `completion: false`；投递不写 `decisions`，不改事项状态。投递 `event_id` 必填。
- 读 scope `jellit.behavior.read`；投递写 `jellit.behavior.write`；反馈写 `jellit.feedback.write`。只读消费者不能伪造写事件。
- 删除回执是 D1 capability：`{ deleted: true, deleted_at, kind, version, state }`；`sub_hash` 是凭证，公开只读、不需要访问令牌、不经过 DO，未知/格式不合法 404，按来源 IP 限流。`deleted_at` 为 epoch 毫秒，`kind ∈ account_purged/user_data_delete`。`state` 两阶段：清理前 `scheduled`，清理成功后 `complete`；失败保持 `scheduled`。
- 回执在账号/数据清理之前写入；`deleted_subs`、DO 数据与 R2 对象删除后仍保留。
- account-purged 是升级写：若已有 `user_data_delete` 回执，升级 `kind=account_purged` 并刷新 `deleted_at`；同一 account-purged 重放保留第一次账号删除时间，`state` 回到 `scheduled` 等 Task 8 完成清理。
- 来源隐私删除的墓碑事件不携带 `source.revision`，因此相同/更旧/省略 `source_revision` 都是合法删除；事件幂等仍由 `idempotency_key` 与内容摘要保证。
- 隐私删除产生来源墓碑后，`restoreItem` 拒绝恢复该来源的事项，`revertAction` 返回 `ok:false` 并保留墓碑，避免 agent undo 复活已删除正文。

### `docs/contracts/jellit.action.v1.json`

- `schema_version = jellit.action.v1`。
- 托付请求冻结：`schema_version, idempotency_key, source_product, source_item_id, source_revision, derived`；`derived` 允许 `title/due_at/category`。
- 回执冻结：`schema_version, source_product, source_item_id, source_revision, item_id, state, revision, updated_at, tombstone`；不含标题或原始记录。
- 来源稳定 ID 为 `(source_product, source_item_id)`；同一项目 `source_revision` 单调前进，来源修订只更新未被用户改过的 `title/due_at/category`。
- 事项 ID 由稳定来源 ID 哈希派生，保证同一来源重试只建一个事项；`idempotency_key` 直接作为 `event_id`，同键重放返回同一回执。
- `done/abandoned/muted` 不因来源修订复活；`muted` 保留 `muted_at` 且不更新派生字段。
- 来源取消走 `POST /v1/handoffs/cancel`，停止 `candidate/served` 窗口与 `scheduled` 提醒；重复取消同键不重复写事件。
- 来源隐私删除走 `POST /v1/handoffs/delete`：删除 `items` 正文行与 live 来源绑定，写 `item.source_deleted` 墓碑事件，保留只含稳定来源 ID/时间的回执墓碑；后续来源修订只返回 `state: deleted`，不重建事项。账号级删除仍归 Task 8。
- 不接受 issuer 映射；`source_links` 只写 `source_type/source_id/source_revision`。
- 存储说明：每个活跃托付占两个 DO `meta` 键（`handoff.source:<sha256>`、`handoff.item:<item_id>`）；隐私删除后保留一个不含正文的墓碑键。Task 8 export/import 必须包含 `meta`。

## 实现要点

- `privacyDeleteEnvelope` 的 `source.revision` 明确为 `undefined`，墓碑元数据保留 `record.source_revision`；`appendEvent` 对 NULL source revision 跳过单调检查。
- `handoffRestoreBlocked` 读取 `behavior_source` 对应的来源记录，墓碑存在时 `restoreItem` 抛 409；`revertAction` 捕获并返回失败消息。
- `deletion_receipts` 增加 `state`；`DELETE /v1/me/data` 成功后调用 `markDeletionReceiptComplete`，失败/中途错误保持 `scheduled`。
- `recordDeletion` 的 account-purged 回执使用 `ON CONFLICT` 升级 kind 与时间；user_data_delete 仍为 `INSERT OR IGNORE`，不会降级账号回执。
- DO 旧 `deletion_receipts` 表标记 DEPRECATED，保留建表兼容旧 DO，但 `deleteAllData` 不再处理它；D1 是唯一 capability 来源。
- `migrations/0005_deletion_receipts.sql`：D1 `deletion_receipts(sub_hash PRIMARY KEY, deleted_at, kind, version)`，无内容列。
- `src/meta/d1.ts`：`putDeletionReceipt`（`INSERT OR IGNORE` 幂等）与 `getDeletionReceipt`（只读 capability）。
- `src/routes/auth-events.ts`：CausallyID account-purged 校验通过后先写回执，再写墓碑与 pending 删除任务。
- `src/routes/me.ts`：`DELETE /v1/me/data` 在 DO/R2 清理前写 `kind=user_data_delete` 回执；写失败 503 且不删除。
- `src/routes/behavior.ts`：删除回执改为 D1 only；公开路由按 IP 限流。
- `src/lib/auth.ts`：删除 capability 路径跳过 `requireScope`；行为/行动仍用各自最小 scope。
- `src/app.ts`：删除 capability 跳过 DO/hub 中间件；`CursorGoneError → 410`；delivery 写 scope、feedback 写 scope。
- `src/store/user-store.ts`：`item.updated` payload 只写字段名与安全状态；用户编辑 `title/due_at/category` 时标记来源绑定。
- `src/do/behavior.ts`：来源修订更新未编辑的 category；隐私删除、墓碑回执、meta 绑定/墓碑。
- `test/workers/real-runtime.test.ts`：真实 workerd 下 cursor 410 与公开删除 capability 用例。

## 风险与后续

- **部署前置**：生产 Luwu 客户端需要在 CausallyID 登记新增 scope `jellit.behavior.write`、`jellit.feedback.write`；未登记前投递/反馈会 401。未修改 Luwu 仓库。
- **D1 迁移**：生产必须先应用 `0005_deletion_receipts.sql` 再部署 Worker；未迁移时删除回执读写会失败关闭（DELETE 返回 503，回执查询返回 503）。local migration 不代表生产已就绪。
- **删除顺序**：account-purged 的 `deletion_receipts` 回执与 `deleted_subs/pending_deletions` 在同一个 D1 batch 提交，不会出现“有回执没有删除任务”；batch 失败返回 503，平台重试幂等补齐。
- **Task 8 分工**：来源驱动的隐私删除已由 `/v1/handoffs/delete` 处理；账号级 DO/R2/D1 清理仍由 Task 8 消费者执行。Task 8 必须在清理成功后调用 `markDeletionReceiptComplete` 把账号回执推进到 `complete`，失败保持 `scheduled`；export/import 必须覆盖 DO `meta`，否则 `handoff.*` 绑定与墓碑会丢。
- **增长/保留**：活跃托付固定两个 `meta` 键；隐私删除后保留一个墓碑键用于回执与删除对账。账号删除会清空 DO `meta`，D1 capability 回执独立保留。
- **跨仓库夹具**：当前合同夹具与测试只有 JellIt 侧；GleanIt 消费者按同一 `docs/contracts/*.json` 运行的测试是行动/行为链上线的门禁，尚未在本仓库验证。
- **真实运行时覆盖**：workerd 套件已覆盖 cursor 410 与删除 capability；投递/反馈写 scope、隐私删除与 restore 拒绝仍在 Node `node:sqlite` 适配器下覆盖。
