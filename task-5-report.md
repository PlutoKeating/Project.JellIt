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
