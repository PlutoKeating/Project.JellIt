# JellIt Cloudflare bindings

记录 `backend/wrangler.toml` 的平台绑定，供部署与运维核对。这里不放任何密钥；Worker secrets 只存在于 Cloudflare 与本地 `.dev.vars`。

## Worker

- 名称：`j-nify-backend`（工程标识；对外产品名 JellIt）
- 入口：`backend/src/index.ts`
- 路由：当前线上 `jnify.plutokeating.beer`；`jellit.plutokeating.beer` 为切流目标，DNS/Worker Route 就绪后切换，再删除 jnify。
- `workers_dev = false`

## D1

- binding：`DB`
- database_name：`jellit`
- database_id：`b10ec3ef-af2a-40cf-b3b6-22333e30abfb`
- migrations_dir：`backend/migrations/`
- 迁移：
  - `0000_account_deletion.sql`：`deleted_subs`、`pending_deletions`
  - `0001_meta.sql`：账号、设备、到期待处理、对象索引、用量日志、管理配置
  - `0002_usage_log_scoped_event.sql`：`usage_log` 按账号/事件去重
  - `0003_account_deletion_barriers.sql`：删除屏障
  - `0004_account_deletion_barrier_tokens.sql`：并发删除 token
  - `0005_deletion_receipts.sql`：删除 capability 回执（`state=scheduled/complete`）

生产应用迁移：`cd backend && npx wrangler d1 migrations apply jellit`（需要维护者授权）。

## Durable Objects

- binding：`USER_HUB`
- class：`UserHub`（SQLite 后端）
- migration tag：`v1`，`new_sqlite_classes = ["UserHub"]`
- 每个账号一个实例：`idFromName(sub)`

## R2

- binding：`JELLIT_OBJECTS`
- 状态：已创建（2026-12-02 11:58，Cloudflare 账号内），部署时由 `backend/wrangler.toml` 的
  `[[r2_buckets]]` 绑定到该桶；不是待创建的前置项。
- 桶：`jellit-objects`（私有，无公开 URL；不配置 `r2.dev` 或自定义公开域）
- 对象键：`u/<sha256(sub)>/<kind>/<contentId>`，`kind` 当前为 `attachments` / `exports`；
  键里不放原始 sub、文件名或正文。
- 账号对象枚举与删除只读 D1 `object_index`，不做桶级前缀列举；孤儿对象不会被猜出来。
- 导出：`POST /v1/me/export` 返回 JSON manifest、DO 转储引用与对象清单，不内联正文或 HTML。
- 部署前核对 Worker 的 `JELLIT_OBJECTS` 绑定仍指向 `jellit-objects`；绑定缺失时上传/读取/导出返回 503。

## 相关 vars

- `ALLOWED_HOSTS`：`jellit.plutokeating.beer,jnify.plutokeating.beer`（切流前 jnify 为线上主机；切流后只留 jellit）
- `DELETION_CONSUMER_READY`：`0`（只控制 RISC 回调是否回 202；cron 消费者独立运行，验证后再改 `1`）
