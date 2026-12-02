# JellIt Cloudflare bindings

记录 `backend/wrangler.toml` 的平台绑定，供部署与运维核对。这里不放任何密钥；Worker secrets 只存在于 Cloudflare 与本地 `.dev.vars`。

## Worker

- 名称：`j-nify-backend`（工程标识；对外产品名 JellIt）
- 入口：`backend/src/index.ts`
- 路由：`jellit.plutokeating.beer` 为主域名；`jnify.plutokeating.beer` 为过渡别名，切流后从 `ALLOWED_HOSTS` 与 Cloudflare Route 删除。
- `workers_dev = false`

## D1

- binding：`DB`
- database_name：`jellit`
- database_id：`b10ec3ef-af2a-40cf-b3b6-22333e30abfb`
- migrations_dir：`backend/migrations/`
- 迁移：
  - `0000_account_deletion.sql`：`deleted_subs`、`pending_deletions`
  - `0001_meta.sql`：账号、设备、到期待处理、对象索引、用量日志、管理配置

生产应用迁移：`cd backend && npx wrangler d1 migrations apply jellit`（需要维护者授权）。

## Durable Objects

- binding：`USER_HUB`
- class：`UserHub`（SQLite 后端）
- migration tag：`v1`，`new_sqlite_classes = ["UserHub"]`
- 每个账号一个实例：`idFromName(sub)`

## R2

- 状态：占位，Task 1 未绑定。
- 计划 binding 名：`ATTACHMENTS`（Task 4 实现 R2 附件、导出与删除枚举时加入）。
- 桶：私有，无公开 URL；对象键使用 `u/<sha256(sub)>/<kind>/<contentId>`。

## 相关 vars

- `ALLOWED_HOSTS`：`jellit.plutokeating.beer,jnify.plutokeating.beer`（过渡期）
- `DELETION_CONSUMER_READY`：`0`（Task 8 消费者就绪后改 `1`）
