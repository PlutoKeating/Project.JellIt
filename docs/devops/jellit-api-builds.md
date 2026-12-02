# jellit-api：独立 Worker 本地候选

`backend/wrangler.jellit-api.jsonc` 使用 `src/index.ts`，无 routes/custom domain、assets、workers.dev 或预览 URL。此配置**还不能直接部署到生产**。旧 [`deploy-backend.yml`](../../.github/workflows/deploy-backend.yml) 与 [`wrangler.toml`](../../backend/wrangler.toml) 保留，仍指向旧 Worker；未改变 Pages 的 `feature/edge`。

## 无凭据验收

使用干净 Git 工作树、Node 24 / npm 11；不放 `.env`、`.dev.vars`、Cloudflare 凭据或第三方凭据。保留仓库根的 `site.json`（`src/lib/site.ts` 的编译输入），不安装或构建 website，不需要 `website/dist`。

```sh
cd backend
npm ci --include=dev
npm run test:jellit-api
```

`build:jellit-api` 类型检查并用锁定的 Wrangler 和显式配置 dry-run。验收脚本在 loopback workerd 加载该 bundle、应用仓库 SQL 到临时 D1，以本地临时 ES256 公钥服务验签。检查 `/health` JSON（服务字段沿用 `jnify-backend`）、`/v1/items` 无令牌 401、`/auth/verify` JSON 404。错签事件回 400，墓碑/任务/回执均为零；同形状正确签名的本地对照事件回 503，三表各一行，说明确实经过验签与持久化。测试数据随运行时释放。

## 唯一生产 Git 触发器（目标配置，未连接）

| Workers Builds 设置 | 授权切换后的值 |
|---|---|
| Worker / 仓库 | `jellit-api` / `PlutoKeating/Project.J-nify` |
| Production branch | `main`；不监听候选分支或 Pages 的 `feature/edge`，关闭非生产分支构建/版本上传 |
| Root / 安装 | `backend`；Node 24、npm 11；禁用自动安装时在 build command 中显式 `npm ci --include=dev` |
| Build command | `npm ci --include=dev && npm run test:jellit-api`（禁用重复自动安装） |
| Deploy command | `npx --no-install wrangler deploy --config wrangler.jellit-api.jsonc`；**仅供授权后的 Builds 使用** |
| Watch paths（仓库相对） | `backend/**`、`site.json`；Pages 独立构建静态站点 |

不得接受自动发现的旧默认配置；先核对 Builds 所选脚本名、根目录、实际命令与目标账号。如果平台校验仍选择 `j-nify-backend`，停止接入，不能靠重命名线上 Worker 或省略 `--config` 绕过。此轮无 Dashboard / 云构建证据。

## 切换门（首次远端 deploy **之前**）

1. 维护者核对 [绑定清单](../../deploy/cloudflare/jellit/bindings.md) 中 D1 `jellit` 的 ID、私有桶 `jellit-objects`、`USER_HUB` 类和两边实际命名空间。同名类、`idFromName(sub)`、`v1/new_sqlite_classes` **不能把旧 Worker 的 DO 状态搬到新 Worker**。先完成授权的数据连续性方案、备份/恢复演练（含墓碑、回执、旧账号读写）、单写者和回滚核验；否则不部署。不得用空的新 DO 配共享旧 D1/R2 上线。
2. `*/15 * * * *` 是真实的删除消费者。即使完全无 HTTP route 且 `DELETION_CONSUMER_READY="0"`，部署就可能消费共享 D1、清理 DO/R2。先冻结写入并协调停止旧消费者，核对 pending、备份、命名空间和回滚负责人，保证全程至多一个正确命名空间的消费者；无法保证则维持本地 dry-run。`0` 只控制正确签名回调的应答，本轮不翻 `1`。
3. 迁移是独立审批步骤，不把远端写入放进 build/test 或预览分支。核对备份与 `migrations/0000…0005`、目标 D1 ID，维护者在批准的迁移窗口从 `backend` 用 `npx --no-install wrangler d1 migrations list DB --remote --config wrangler.jellit-api.jsonc` 核对，按需 `npx --no-install wrangler d1 migrations apply DB --remote --config wrangler.jellit-api.jsonc`，再 list 核验。DO 迁移随 Worker 部署，须先通过第 1 项。
4. **在候选变更进入 `main` 或启用新生产 Git 触发器之前**，审批、冻结发布、停用旧 `deploy-backend.yml` 的 push 与 dispatch 并确认无排队/运行的旧部署，避免双发；本轮不改旧工作流。核对其他手动写入工作流、撤销旧部署权限；回滚旧版本要先停止新写者/cron 和新触发器，再按演练恢复数据绑定、路径与唯一写者，不能仅回退 DNS。
5. 分配新 Worker 独立的最小权限；按功能单独配置、轮换必要运行时凭据，不复制旧 secrets。`JNIFY_DATA_*` 不配置：旧配置回填代码仍在受保护的 `/admin/api/config/backfill`，常规 API 不依赖它。`/admin` 和 `/admin/index.html` 是 `src/routes/admin.ts` 内嵌 HTML，**随 bundle 存在**，未移除；不授予公开 admin route，不给全域通配符/custom domain。需要管理面时另做授权与访问门。
6. 最后单独批准同域路由并核验所有路径归属：当前业务实际用 `/v1/*`、健康检查 `/health`、删除事件 `/api/auth/events`；单挂 `/api/*` 不会让前两者可用。切换方案须明确窄路由或另行适配并验证，`/auth/verify` 与网站继续交 Pages。逐项核对 Host/CORS、无令牌 401、事件回调和旧客户端，不接管静态路径。线上账号、路由、迁移、cron 独占、凭据与真实已有用户数据均待维护者验证。
