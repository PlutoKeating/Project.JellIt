# JellIt Edge Task 5 复审修复记录（feature/edge @ 67c34d1 之后）

## RED：复审发现（修复前）

1. 只有 `node:sqlite` 进程内门面，没有真实 workerd/Miniflare 运行时；DO `ctx.storage.sql` / `transactionSync`、DO RPC 的 DomainError、真实 D1 迁移、真实 R2 都没有被测试覆盖。
2. `DELETE /v1/me/data` 只清 `UserStore` 列出的大表，`meta`（profile.nickname / profile.timezone）残留；也不删 R2 对象与 D1 `object_index`，却返回“已删除你在 JellIt 的全部数据”。
3. `system_config → admin_config` 没有回填路径；admin 配置为空时 Worker 无提示。
4. `admin.ts` 仍依赖 `makeDb` / `restGet`，`legacy-boundary.test.ts` 没有把 `/admin/api/metrics/closure`、`/admin/api/costs` 作为命名例外钉住。
5. 0001 缺失时 `/admin/api/config/*`、`/admin/api/docs` 走 500，而不是与 `/api/meta` 一致的 503。
6. `usage_log.event_id` 不校验格式，唯一索引是全局 `event_id`，跨账号会互相阻塞。
7. 没有两个真实 bearer token 的跨 sub 测试（A 上传、B 404、A/B 不同 DO）。
8. `admin_config.updated_at` schema 是 INTEGER，`putConfig` 写 ISO 字符串。
9. `/v1/me/profile` 返回原始 CausallyID sub。
10. 无 agent 文档时 `buildSystemPromptWithDocs` 直接 return 兜底 prompt，跳过新会话记忆注入。
11. 多处文档/注释仍写配置来自 `system_config`。
12. `/v1/now` 的 `item.updated` 状态推进是独立事件，没有和 nudge 创建同事务；复审要求显式标注。

## GREEN：修复后实测

### 真实运行时 suite（新增）

```bash
cd backend
npm run test:workers
```

结果：`Test Files 1 passed (1)`，`Tests 12 passed (12)`。

覆盖：

- `test/workers/setup.ts` 在真实 Miniflare D1 上应用 `migrations/0000+0001+0002`；
- 真实 `UserHub`：`ctx.storage.sql`、`transactionSync`、`initSchema`，新 stub 仍读到同一份数据；
- DO RPC 的 `ConflictError`/`NotFoundError`/`BadRequestError` 经真实 RPC 后仍映射为 409/404/400；
- `deleted_subs` 墓碑让真实 bearer token 得到 410；
- `usage_log.event_id` 按 `(sub_hash, event_id)` 唯一，任意文本 422；
- `admin_config` 真实 D1 读写、`updated_at` 整数毫秒；
- 真实 R2 上传/读取/跨 sub 404/导出/删除枚举，A 删除后对象与 `object_index` 行都消失、B 不受影响；
- 真实 `makeApp` 的 Host 白名单、CORS、`/v1/me/profile` 与 `/v1/me/export` 同时挂载，profile 不返回原始 sub；
- `SELF` 入口（`src/index.ts` 的 `makeApp(process.env)`）在真实运行时能拿到 D1/DO 绑定，profile 返回 200。

环境说明（不掩盖）：本机 `npm install` 下载 `@cloudflare/vitest-pool-workers@0.23.0` 的嵌套 `@cloudflare/workerd-linux-64@1.20260815.1` 二进制时网络长时间停滞，未在本次等待窗口内完成。`package.json` / `package-lock.json` 已声明该依赖；为完成本机验证，把嵌套 `bin/workerd` 临时指向已安装的顶层 workerd `1.20260828.1`（`node_modules` 不入库）。干净环境执行 `npm ci` 后会下载锁文件里的 1.20260815.1。若同样遇到下载受限，可用：

```bash
MINIFLARE_WORKERD_PATH=$(pwd)/node_modules/@cloudflare/workerd-linux-64/bin/workerd \
  npx vitest run --config vitest.workers.config.ts
```

### 既有验证

```bash
cd backend
npx vitest run test/routes-store.test.ts test/legacy-boundary.test.ts test/integration.test.ts
# Test Files 3 passed (3), Tests 39 passed (39)

npm test
# Test Files 29 passed (29), Tests 238 passed (238)

npm run typecheck
# tsc --noEmit，无输出，退出 0

cd ../frontend
flutter analyze
# No issues found! (ran in 0.6s)

flutter test
# All tests passed! (+24)

cd ..
git diff --check
# 无输出
```

## 逐项修复

1. 真实运行时 harness：`backend/vitest.workers.config.ts`、`backend/test/workers/setup.ts`、`backend/test/workers/real-runtime.test.ts`；默认 `vitest.config.ts` 排除 `test/workers/**`，`npm test` 不会误跑 workerd suite。
2. `UserStore.deleteAllData` 现在删 `meta` 与 `deletion_receipts`，只写回内部 `schema_version`；`DELETE /v1/me/data` 在 DO 清空后调用 `deleteAccountObjects` + `purgeObjectIndexes`。R2/D1 不可用返回 503 与“事项已删、附件未删”。
3. 新增 `POST /admin/api/config/backfill`（`lib/legacy-config.ts`）：只导入 `llm`/`alerts`/`agent_docs`，支持 `dry_run`，按值比较幂等；`/admin/api/meta` 增加 `configBackfill` 并在缺 key 且 `JNIFY_DATA_*` 仍配置时 `console.warn`。
4. `admin.ts` 用 `LEGACY_ADMIN_ROUTES` / `LEGACY_BACKFILL_ROUTE` 和 `LEGACY（Task 6 删除）` 注释标出剩余旧依赖；两个看板在 `JNIFY_DATA_*` 缺失时显式 503。`legacy-boundary.test.ts` 钉住名字、调用次数与 503。
5. `/api/config/*`、`/api/docs*`、`/api/alerts/*`、`/api/playground` 增加 `requireMetaSchema` 预检，0001 缺失统一 503 `d1 schema not ready`，并有单测。
6. 新增 `migrations/0002_usage_log_scoped_event.sql`：唯一索引改为 `(sub_hash, event_id)`；`/v1/metrics/events` 只接受 UUID 或 32/40/64 位十六进制 hash，冲突子句同步改复合键。
7. 真实运行时测试用两个真实 bearer token：A 上传、B 404、A/B `idFromName` 不同且数据隔离。
8. `putConfig` 写毫秒整数；0002 把旧的 ISO `updated_at` 归一为毫秒整数，有单测。
9. `/v1/me/profile` 返回 `{ account_id: sha256(sub), nickname }`，不再返回原始 sub；测试断言响应体不含 sub。
10. 无文档时仍走新会话记忆注入；`test/agent-full.test.ts` 增加无文档 + memory 用例。
11. 更新 `docs/API.md`、`docs/ARCHITECTURE.md`、`docs/HANDOVER.md`（含回填 runbook）、`docs/JENNIFER_AGENT_REPORT.md`、`docs/devops/{smtp,SECRETS_REGISTRY}.md`。
12. `src/routes/now.ts` 明确注释该状态推进是 Task 7 前的已知非原子路径。

## 仍未验证 / 剩余风险

- 没有在真实 Cloudflare 账号上执行 `wrangler d1 migrations apply`、R2 生产桶或生产 DO；以上证据来自本地 workerd/Miniflare。
- 本机嵌套 workerd 二进制下载未完成（见上），因此 `npm run test:workers` 的成功依赖顶层 workerd 临时软链；干净环境需确认 `npm ci` 能拿到 `@cloudflare/workerd-linux-64@1.20260815.1`。
- `task-5-report.md` 之前不存在，本文件是新建而非追加。
- `src/index.ts` 仍以 `process.env` 构造 app；本次 SELF 入口测试已证明该运行时能拿到绑定，因此未改生产入口。

---

# Task 5 复审第二轮（删除竞态与部分失败）

## RED（修复前实测）

```bash
cd backend
npx vitest run test/routes-store.test.ts test/integration.test.ts
# Tests 4 failed | 15 passed
```

失败点：

- 删除进行中上传返回 `201`，期望 `409`；删除结束后 R2 里留下并发上传的对象。
- R2 运营删除失败返回 `500`，期望 `503` + `failure_stage: 'object_storage'`。
- D1 运营失败返回 `500`，期望 `503` + `failure_stage: 'd1'`。
- 删除响应仍是 `deleted_attachments`，没有准确的 `deleted_object_keys`。

真实运行时 suite 在加入 0003 断言后也无法启动（`0003_account_deletion_barriers.sql` 尚不存在）。

## GREEN（修复后实测）

```bash
cd backend
npm run test:workers
# Test Files 1 passed (1), Tests 13 passed (13)

npx vitest run test/routes-store.test.ts test/integration.test.ts test/legacy-boundary.test.ts
# Test Files 3 passed (3), Tests 42 passed (42)

npm test
# Test Files 29 passed (29), Tests 244 passed (244)

npm run typecheck
# tsc --noEmit，无输出，退出 0

cd ..
git diff --check
# 无输出
```

新增/调整的保证：

1. `0003_account_deletion_barriers.sql` 落 `account_deletion_barriers`；`DELETE /v1/me/data` 先写屏障，再清 DO。
2. `putAttachment` 改为“条件预留索引行 → 写 R2 → 复查屏障与索引行”；屏障存在时返回 409，不再产生 R2 对象或索引行。
3. 删除侧循环 `deleteAccountObjects` 直到键集稳定，再用实际键集 `purgeObjectIndexes`，最后 `countObjectIndexes` 为 0 才解除屏障；最多 6 轮，避免无限循环。
4. 真实运行时竞态测试用 `GatedR2` 把 R2 delete 卡住：删除中上传 409，释放后删除 200，R2 对象与索引均为 0，完成后上传恢复 201。
5. R2/D1 运营失败分别返回 503 + `failure_stage`；屏障保留，后续上传继续 409。
6. `deleteAllData` 加入 `behavior_cursors`；真实运行时删除后断言 `behavior_cursors` 与 `behavior_events` 计数为 0。
7. `post /admin/api/config/backfill` 在写入后调用 `invalidateAgentDocs`，单测验证缓存立即失效。
8. `event_id` 统一 `toLowerCase()`；大小写 UUID 变体只记一次。
9. `.github/workflows/ci.yml` 的 backend job 增加 `npm run test:workers`。
10. 更新 `docs/API.md`、`docs/ARCHITECTURE.md`、`backend/src/lib/auth.ts` 中 `users.id` / `ensureUser` 的旧描述。

## 仍未验证 / 剩余风险

- GitHub Actions 的 `npm run test:workers` 尚未实际运行；本机 `npm ci --dry-run --ignore-scripts` 能解析锁文件（`workerd 1.20260815.1`），但完整二进制下载仍未在本机完成。CI/干净环境需要能访问 npm registry 的 `@cloudflare/workerd-linux-64` tarball。本机验证仍使用顶层 workerd 的临时软链（不入库）。
- 没有对真实 Cloudflare 生产 D1/R2/DO 执行迁移或删除；证据来自本地 workerd/Miniflare。
- 删除循环最多 6 轮；若屏障写入/删除持续竞争会返回 503 并保留屏障，需要人工重试，不会静默放过孤儿对象。

---

# Task 5 复审第三轮（D1 参数上限、原子复查、并发 token）

## RED（修复前实测）

```bash
cd backend
npx vitest run test/d1-index.test.ts test/r2-objects.test.ts test/routes-store.test.ts
# Tests 4 failed | 64 passed
```

失败点：

- `purgeObjectIndexes` 对 205 个键只发一条 `IN (...)`，绑定参数 206 个；测试看到 1 次调用、参数数超过 100。
- 上传 post-check 是“先读索引行、再读屏障”两条查询；交错测试中旧实现返回 201。
- 补偿删除 R2 失败时仍删索引行；测试期望保留指针并返回 `r2_operation_failed`。
- `beginAccountDeletion` 没有 per-run token；旧 run 的 `finish` 会清掉新 run 的屏障。

（6 轮不稳定上限在旧实现里已存在，新增测试作为回归保护，未列入 RED。）

## GREEN（修复后实测）

```bash
cd backend
npm run test:workers
# Test Files 1 passed (1), Tests 13 passed (13)

npx vitest run test/routes-store.test.ts test/r2-objects.test.ts test/d1-index.test.ts test/integration.test.ts
# Test Files 4 passed (4), Tests 73 passed (73)

npm test
# Test Files 29 passed (29), Tests 248 passed (248)

npm run typecheck
# tsc --noEmit，无输出，退出 0

cd ..
git diff --check
# 无输出
```

修复：

1. `purgeObjectIndexes` 按每块 90 个键分块（+1 个 sub_hash），测试直接断言每次 bind <= 100 且 205 行全删。
2. 上传 post-check 改为单条 `liveReservedObject` SQL：同时要求 `deleted_at IS NULL` 且 `NOT EXISTS` 屏障；交错测试中旧实现 201，新实现 `account_deleting`。
3. `beginAccountDeletion` 返回随机 token；`finish` / `markAccountDeletionFailed` 都带 `WHERE token = ?`。`0004` 迁移补 `token` 列；重叠删除测试证明旧 run 不能清掉/覆盖新 run。
4. 补偿删除 R2 失败时保留 `object_index` 行，返回 `StorageError('r2_operation_failed')`（路由 503）；R2 对象与索引指针都还在，重试可枚举。
5. 6 轮键集不稳定测试：触发器每轮新增对象键，路由 503、屏障保留、上传 409。
6. `failure_stage: domain_store`、`users.nickname` 文档已更新；`deploy-backend.yml` 增加 `environment: production` + `wrangler d1 migrations apply jellit --remote`，先迁移再 deploy。

## 仍未验证 / 剩余风险

- 生产 Cloudflare / GitHub Actions 未实际运行；`wrangler d1 migrations apply` 步骤和 CI 的 `test:workers` 只做了本地验证与配置。
- 本机嵌套 workerd 二进制下载仍未完成；`npm run test:workers` 依赖顶层 workerd 的临时软链（不入库）。干净环境需 `npm ci` 能下载 `@cloudflare/workerd-linux-64@1.20260815.1`。
- **Worker 在 R2 put 成功之后、post-check 完成之前被终止**：若此时并发删除已清掉索引行，R2 对象会失去唯一指针，屏障/重试枚举不到。当前不做假保证；长期修复列入 Task 8 的 tombstone/R2 生命周期规则。
