# Task 7 报告：行为与行动合同在新数据面实现

## 状态

完成。工作树 `/home/pluto/Project.J-nify.edge`，分支 `feature/edge`，基线 `3d067ab`。

## RED

首轮 `npx vitest run test/behavior-api.test.ts test/contracts.test.ts` 失败：

- `behavior-api.test.ts`：`ReferenceError: afterAll is not defined`（测试文件自身的导入遗漏，已修正）。
- `contracts.test.ts`：`Error: Cannot find module '../src/do/behavior' imported from .../test/contracts.test.ts`。
- 两个测试套件均为 `0 test`，因为实现模块尚不存在。

真正的行为缺口由测试固定下来：快照只能读、事件游标 400/409/410、墓碑无正文、投递幂等且不等于完成、反馈评论不进入事件、删除回执无账号名、托付幂等/来源修订/终态不复活/取消停止未来窗口。

## GREEN

```text
$ npx vitest run test/behavior-api.test.ts test/contracts.test.ts
Test Files  2 passed (2)
     Tests  21 passed (21)

$ npm run test:workers
Test Files  1 passed (1)
     Tests  13 passed (13)

$ npm test
Test Files  31 passed (31)
     Tests  275 passed (275)

$ npm run typecheck
> tsc --noEmit
(无错误)

$ git diff --check
exit 0
```

`test:workers` 输出里的 `Uncaught ... terminal / item not found / invalid timestamp` 是既有负例经真实 DO RPC 产生的预期日志，测试结论为通过。

## 合同决策

### `docs/contracts/jellit.behavior.v1.json`

- `schema_version = jellit.behavior.v1`。
- 事件冻结字段：`schema_version, event_id, cursor, aggregate_type, aggregate_id, kind, authority, revision, occurred_at, recorded_at, source, scope, payload, tombstone`。
- 墓碑冻结字段只保留：`schema_version, event_id, cursor, aggregate_type, aggregate_id, kind, revision, occurred_at, recorded_at, tombstone`；不返回 `authority/source/scope/payload`。
- 来源统一投影为 `source_product / source_item_id / source_revision`，不暴露 `accountId`、`upstream` 或 issuer。
- 快照固定 `generation = head_cursor`；只返回当前事项的 `item_id/status/revision/updated_at/due_at/muted/source`，不含标题/正文。
- 游标边界：缺 `after`/非法 → 400；`after > head_cursor` → 409；`after < oldest_cursor - 1` → 410。`limit` 默认 100、上限 500。
- 行为事件默认禁止 `title/raw_text/chat_text/memory_content/agent_memories/comment/content/text`；测试按字段名与内容哨兵双重检查。
- 投递回执 `authority = delivery_receipt`，响应固定 `completion: false`；投递不写 `decisions`，不改事项状态。
- 反馈 `comment` 只落 `feedback` 领域表，不进入 `behavior_events`。

### `docs/contracts/jellit.action.v1.json`

- `schema_version = jellit.action.v1`。
- 托付请求冻结：`schema_version, idempotency_key, source_product, source_item_id, source_revision, derived`；`derived` 允许 `title/due_at/category`。
- 回执冻结：`schema_version, source_product, source_item_id, source_revision, item_id, state, revision, updated_at, tombstone`；不含标题或原始记录。
- 来源稳定 ID 为 `(source_product, source_item_id)`；同一项目 `source_revision` 单调前进，来源修订只更新未被用户改过的 `title/due_at`。
- 事项 ID 由稳定来源 ID 哈希派生，保证同一来源重试只建一个事项；`idempotency_key` 直接作为 `event_id`，同键重放返回同一回执。
- `done/abandoned/muted` 不因来源修订复活；`muted` 保留 `muted_at` 且不更新派生字段。
- 来源取消走 `POST /v1/handoffs/cancel`，停止 `candidate/served` 窗口与 `scheduled` 提醒；重复取消同键不重复写事件。
- 事项删除后来源绑定保留在 DO `meta` 中，回执按稳定来源 ID 返回 `state: deleted, tombstone: true`。
- 不接受 issuer 映射；`source_links` 只写 `source_type/source_id/source_revision`。

## 实现要点

- `src/do/behavior.ts`：行为流读取、快照、删除回执、托付事务、用户编辑字段所有权。
- `src/services/behavior.ts`：查询/请求体校验与合同错误边界。
- `src/routes/behavior.ts`、`src/routes/feedback.ts`、`src/routes/handoffs.ts`：路由与 scope 接线。
- `src/lib/auth.ts`：新增 `requireScope`，行为/行动接口使用 `jellit.behavior.read` 与 `jellit.handoff.read/write`，不继承 `items.*`；保留 `requireAuth` 既有入口并内部放行这三组前缀。
- `src/store/user-store.ts`、`src/do/user-hub.ts`、`src/store/user-data.ts`：DO 方法暴露。
- `src/app.ts`：挂载路由、注册 scope 中间件、`CursorGoneError → 410`。
- 用户编辑 `title/due_at` 时在 `updateItem` 同一事务内标记来源绑定，来源修订不覆盖。

## 风险与后续

- `recordDeletionReceipt` 已实现为 DO 方法，但真正的账号删除写入仍归 Task 8 的删除消费者；本任务只保证读取回执与合同。
- 行动绑定用现有 `meta` 表存来源修订与字段所有权，没有新增表（避免改动 Task 2 的 schema 表数）；Task 8 导出/恢复需要覆盖这些 `handoff.*` 键。
- `npm run test:workers` 目前只覆盖既有真实运行时路径；Task 7 路由在 Node `node:sqlite` 适配器下覆盖，未新增 workerd 路由用例。
