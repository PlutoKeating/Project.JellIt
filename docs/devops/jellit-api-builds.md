# jellit-api：独立 Worker 本地候选

`backend/wrangler.jellit-api.jsonc` 使用 `src/index.ts`，显式 `triggers.crons=[]`，无 routes/custom domain、assets、workers.dev 或预览 URL。此候选不接流量、不运行删除定时任务。旧 [`deploy-backend.yml`](../../.github/workflows/deploy-backend.yml) 与 [`wrangler.toml`](../../backend/wrangler.toml) 保留，仍指向 `j-nify-backend`；Pages 的 `feature/edge` 不变。

## 无凭据验收

使用干净 Git 工作树、Node 24 / npm 11；不放 `.env`、`.dev.vars`、Cloudflare 凭据或第三方凭据。保留仓库根的 `site.json`（`src/lib/site.ts` 的编译输入），不安装或构建 website，不需要 `website/dist`。

```sh
cd backend
npm ci --include=dev
npm run test:jellit-api
```

`build:jellit-api` 类型检查并用锁定的 Wrangler 和显式配置 dry-run。验收脚本在 loopback workerd 加载该 bundle、应用仓库 SQL 到临时 D1，以本地临时 ES256 公钥服务验签。检查 `/health` JSON（服务字段沿用 `jnify-backend`）、`/v1/items` 无令牌 401、`/auth/verify` JSON 404。错签事件回 400，墓碑/任务/回执均为零；同形状正确签名的本地对照事件回 503，三表各一行，说明确实经过验签与持久化。测试数据随运行时释放。

## 无域候选的唯一 Git 触发器（待维护者授权设置）

在 `jellit-api` 的 Settings → Builds 连接下表的仓库和分支。连接可能立即触发首次构建：先确认目标 Worker 无 Dashboard 域名、路由、cron、队列或服务调用方，也不受其他流水线管理。不能确认时不要连接或推送。这里的 Production branch 是 Builds 的设置名，候选不承担生产流量。

| Workers Builds 设置 | 授权切换后的值 |
|---|---|
| Worker / 仓库 | `jellit-api` / `PlutoKeating/Project.J-nify` |
| Production branch | 仅 `candidate/jellit-api-builds`；关闭非生产分支构建/版本上传，不监听 `main` 或 `feature/edge` |
| Root / 安装 | `backend`；构建变量 `NODE_VERSION=24`、`SKIP_DEPENDENCY_INSTALL=1`，使用 npm 11 和已提交的 lockfile |
| Build command | `npm ci --include=dev && npm run test:jellit-api`（禁用重复自动安装） |
| Deploy command | `npx --no-install wrangler deploy --config wrangler.jellit-api.jsonc`；**仅供授权后的 Builds 使用** |
| Watch paths（仓库相对） | `backend/**`、`site.json`；Pages 独立构建静态站点 |

构建先解析候选配置，cron 非空/缺失、出现 route/routes（包括自定义域）等都会在 typecheck 和 Wrangler 前失败。候选 build/deploy 命令不运行远端 D1 迁移、DO 数据转移或回填；本地模拟 SQL 仅作用于临时 D1。候选首次部署本身会按 Wrangler 声明创建独立的 DO 类，不会导入旧实例。不得接受自动发现的旧默认配置；平台若选择 `j-nify-backend`，停止接入。旧 `main` Action 不改为候选目标，也不手动 dispatch 发布候选。此轮无 Dashboard / 云构建证据。

## 从无域候选切到生产之前

1. 维护者核对 [绑定清单](../../deploy/cloudflare/jellit/bindings.md) 中 D1 `jellit` 的 ID、私有桶 `jellit-objects`、`USER_HUB` 类和两边实际命名空间。同名类、`idFromName(sub)`、`v1/new_sqlite_classes` **不能把旧 Worker 的 DO 状态搬到新 Worker**。先完成授权的数据连续性方案、备份/恢复演练（含墓碑、回执、旧账号读写）、单写者和回滚核验；否则不部署。不得用空的新 DO 配共享旧 D1/R2 上线。
2. 候选保留 scheduled handler 但不注册 cron；旧 Worker 的 `*/15 * * * *` 仍归旧管线维护。`DELETION_CONSUMER_READY="0"` 只控制正确签名回调的应答，不能代替空 cron。未来启用消费者需单独审批生产配置：先冻结写入并停止旧消费者，核对 pending、备份、命名空间和回滚负责人，保证至多一个正确命名空间的消费者，不能放宽候选构建门。
3. 迁移是独立审批步骤，不把远端写入放进 build/test 或预览分支。核对备份与 `migrations/0000…0005`、目标 D1 ID，维护者在批准的迁移窗口从 `backend` 用 `npx --no-install wrangler d1 migrations list DB --remote --config wrangler.jellit-api.jsonc` 核对，按需 `npx --no-install wrangler d1 migrations apply DB --remote --config wrangler.jellit-api.jsonc`，再 list 核验。DO 迁移随 Worker 部署，须先通过第 1 项。
4. **合入 `main` 前**，审批、冻结发布、移除旧 `deploy-backend.yml` 的发布触发器（push 与 dispatch），确认无排队/运行的旧部署；本轮不改旧工作流。正式切换 Builds 分支时替换候选触发器，不并行新增一个。核对其他手动写入工作流、撤销旧部署权限；回滚时先停止新写者/cron 和新触发器，再按演练恢复绑定、路径与唯一写者。
5. 分配新 Worker 独立的最小权限；按功能单独配置、轮换必要运行时凭据，不复制旧 secrets。`JNIFY_DATA_*` 不配置：旧配置回填代码仍在受保护的 `/admin/api/config/backfill`，常规 API 不依赖它。`/admin` 和 `/admin/index.html` 是 `src/routes/admin.ts` 内嵌 HTML，**随 bundle 存在**，未移除；不授予公开 admin route，不给全域通配符/custom domain。需要管理面时另做授权与访问门。
6. 最后单独批准同域路由并核验所有路径归属：当前业务实际用 `/v1/*`、健康检查 `/health`、删除事件 `/api/auth/events`；单挂 `/api/*` 不会让前两者可用。切换方案须明确窄路由或另行适配并验证，`/auth/verify` 与网站继续交 Pages。逐项核对 Host/CORS、无令牌 401、事件回调和旧客户端，不接管静态路径。线上账号、路由、迁移、cron 独占、凭据与真实已有用户数据均待维护者验证。
