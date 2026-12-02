# JellIt Edge Task 6：旧 Node 数据服务冻结与退役记录

## 状态

本地完成，未 push、未部署、未删除任何生产数据或卷。`data/` 冻结只读；部署流水线不再构建/启动/部署它；`backend/src` 只保留一个命名例外——退役前的一次性配置回填 `POST /admin/api/config/backfill`。

**域名状态**：`jnify.plutokeating.beer` 是当前线上主机；`jellit.plutokeating.beer` 是切流目标，DNS/Worker Route 就绪前不设为默认地址。切流步骤见 `docs/devops/cutover.md`。

## 实现内容

1. **`data/` 冻结只读**
   - 新增 `data/LEGACY.md`：冻结状态、生产数据/卷保留、不迁移旧数据、唯一回填例外，以及「先回填 → 核对 `admin_config` → 再关停旧服务」的顺序。
   - `data/README.md` 顶部加冻结说明，并修正账号描述为 CausallyID。
   - `.github/workflows/deploy-backend.yml` 注释明确：本流水线不构建、不启动、不部署旧服务。
   - `backend/.dev.vars.example` 移除默认 `JNIFY_DATA_URL/KEY`，只保留回填窗口的注释示例。

2. **admin 旧接口删除**
   - 删除 `GET /admin/api/metrics/closure`、`GET /admin/api/costs` 及其 SPA 卡片、`loadMetrics` / `loadCosts`。
   - 删除 `restGet` 导入与两个看板实现；`makeDb` 只在回填中间件中调用一次。
   - 未匹配的 `/admin/api/*` 返回 JSON 404，不再回退到 SPA HTML。
   - 保留 `LEGACY_BACKFILL_ROUTE = '/api/config/backfill'`；只有该路径注入旧库客户端，`JNIFY_DATA_*` 缺失时端点返回 503。

3. **配置与文档**
   - `backend/wrangler.toml` 去掉把 `JNIFY_DATA_*` 当请求路径配置的表述，保留「仅回填、以 secrets 提供、回填后删除」的说明；`[assets]` 未动（切流任务负责移除）。
   - `backend/src/config.ts`、`backend/src/db/index.ts`、`backend/src/app.ts` 的注释与实际部署形态对齐。
   - `README.md` / `README_EN.md` / `docs/ARCHITECTURE.md` 改为 Worker + 每用户 DO + D1 + R2，并把旧服务写成冻结只读。
   - `docs/API.md` 删除已移除的两个看板端点，回填端点标为 LEGACY。
   - `docs/HANDOVER.md` §6.1 写明退役顺序与核对标准；`docs/QUICK_START.md`、`docs/devops/{SECRETS_REGISTRY,website-deploy,smtp,release,email-callback}.md` 同步。
   - `backend/scripts/smoke-production.ts` 的 Admin 冒烟从 `/admin/api/costs` 改为 `/admin/api/meta`；CI backend job 不再安装 `data/` 依赖。

4. **用户可见文案**
   - Flutter 登录页、设置页、我的页、隐私说明、关于页与相关测试：PlutoKeating → CausallyID，存储描述改为 DO/D1/R2；官方站点链接读 `AppConfig.publicSiteUrl`（当前线上 jnify）。
   - 官网 Footer、隐私政策、深链回退页与测试同步；历史决策登记与内部工程标识（`jnify` 包名、数据库名、`data.jnify.plutokeating.beer`、仓库名）保留。

5. **边界测试**
   - 请求路径无旧库引用；`/v1` 与业务服务无 `JNIFY_DATA` / `makeDb` / PostgREST 调用。
   - `backend/src` 只有 `config.ts`、`db/index.ts`、`lib/legacy-config.ts`、`routes/admin.ts` 四个文件出现旧库引用；PostgREST 客户端只在 `db/index.ts` 与 `legacy-config.ts`。
   - admin 内 `makeDb` 1 次、`restGet` 0 次、`c.get('db')` 1 次、`c.env.JNIFY_DATA_URL/KEY` 各 3 次，全部属于回填链路；不按注释出现次数断言。
   - 已删端点 404、回填未配置时 503；部署流水线不启动旧服务；`data/LEGACY.md` 存在且写明冻结与回填顺序。

## 复审修复（本次提交）

1. **不再把默认地址指向未解析的 jellit**
   - 新增仓库根 `site.json`：`publicSiteUrl` 指向当前线上 `https://jnify.plutokeating.beer`，`targetSiteUrl` 记录切流目标 jellit。
   - `backend/src/lib/site.ts` 与 `website/src/config/site.ts` 都从 `site.json` 导出 `PUBLIC_SITE_URL`；backend smoke 与官网 Footer 使用这个常量。
   - Flutter `AppConfig.prodBackendBaseUrl` 恢复为当前线上 jnify，`publicSiteUrl` 复用它；「我的 → 关于」不再写死域名。
   - 测试改为引用常量：website `app.test.tsx` 用 `PUBLIC_SITE_URL`；Flutter widget test 用 `AppConfig.publicSiteUrl`。
   - 新增 `docs/devops/cutover.md`：说明 DNS/Worker Route、`site.json`、Flutter 常量、`ALLOWED_HOSTS`/`CORS_ORIGINS`、文档与验证的切换顺序。
   - 生产 `CORS_ORIGINS` 同时接受 jnify 与 jellit，避免切流前浏览器来源被拒。

2. **文案与配置补齐**
   - `frontend/.env.example` 的 Base URL/账号说明改为当前 jnify + CausallyID。
   - `README.md` 路线图移除「指标看板/成本看板已具备」的当前时态，与 README_EN 对齐。
   - `docs/HANDOVER.md` 管理面与 M3 行改为“为退役 jnify-data 做准备而移除”的指标/成本看板。
   - `data/README.md` 不再说 `.dev.vars.example` 默认指向旧服务。
   - `backend/src/app.ts`、`frontend/.../app_config.dart`、`docs/ARCHITECTURE.md` 统一为「Worker `[assets]` 静态站」，不再混用 Pages。
   - `AGENTS.md` 的账号 issuer 改为 CausallyID，命令与目录说明改为冻结旧服务。

3. **边界测试不再钉注释**
   - 去掉 `JNIFY_DATA` 注释出现次数断言，改为断言 `makeDb` 调用点、`c.get('db')` 与 `c.env.JNIFY_DATA_*` 调用点。
   - PostgREST 检查扩到整个 `backend/src`：`restGet/restInsert/restUpdate/restDelete/restRpc` 与 `rest/v1` 只允许出现在 `db/index.ts`、`legacy-config.ts`。

4. **报告去除个人路径**
   - 验证命令改用 `TMPDIR="$(mktemp -d -p "$HOME/.cache")"`，不写本机绝对路径。

## 第二轮复审修复

1. **文案统一为“jellit 是切流目标，jnify 是当前线上”**
   - `backend/src/app.ts`、`backend/wrangler.toml`、`backend/src/config.ts`、`backend/test/host-origin.test.ts` 的注释与测试标题同步。
   - `README.md`、`docs/HANDOVER.md` 的看板说明改为「为退役 jnify-data 做准备而移除」，不再说旧服务已退役。

2. **默认 Host 不再拒绝线上主机**
   - `DEFAULTS.ALLOWED_HOSTS` 改为 `jnify.plutokeating.beer,jellit.plutokeating.beer`，与 `wrangler.toml` 一致。
   - `host-origin.test.ts` 新增「未配置 ALLOWED_HOSTS 时默认接受 jnify 与 jellit」；生产测试直接使用 wrangler 的 CORS 配置，并新增 jnify 来源放行用例。
   - `account-delete.test.ts` 的 wrangler 断言同步新顺序。

3. **切流会真正重新部署并验证线上页脚**
   - `.github/workflows/deploy-backend.yml` 的 `paths` 加入 `site.json`；手动 `workflow_dispatch` 也在切流文档中写明。
   - `backend/scripts/smoke-production.ts` 增加 `assertSiteLinkServed()`：拉取线上官网 HTML 与同源 script bundle，断言其中包含 `site.json` 的 `publicSiteUrl`，避免只看 HTTP 200。
   - `docs/devops/cutover.md` 增加 CORS 保留顺序、线上页脚/About 链接人工核对，以及两个有意不跟随 `site.json` 的例外（天地图 Referer、CausallyID 删除回调）。

## 验证结果（第二轮复审后实测）

```bash
cd backend
npx vitest run test/legacy-boundary.test.ts test/host-origin.test.ts test/routes-store.test.ts
# Test Files 3 passed (3), Tests 54 passed (54)

npm test
# Test Files 29 passed (29), Tests 254 passed (254)

npm run typecheck
# tsc --noEmit，无输出，退出 0
```

```bash
cd frontend
flutter analyze
# No issues found! (ran in 0.8s)

TMPDIR="$(mktemp -d -p "$HOME/.cache")" flutter test --no-pub
# 00:01 +25: All tests passed!
```

说明：本机 `/tmp` 的 per-user 配额在默认并发下会触发 `Disk quota exceeded (errno 122)`，导致单个测试文件加载失败；把 `TMPDIR` 指到 `$HOME/.cache` 下后默认并发 25 项全过。

```bash
cd website
npm test
# Test Files 7 passed (7), Tests 38 passed (38)

npm run lint
# eslint 无输出，退出 0

npm run build
# vite build 成功
```

```bash
cd ..
git diff --check
# 无输出
```

## 仍未验证 / 剩余风险

- 未在真实 Cloudflare 生产执行 D1 迁移、回填、域名切换或关闭旧服务；本任务只改代码、文档和本地测试。
- 回填必须先于旧服务关停：若先停服务，旧 `system_config` 无法再读。生产操作顺序见 `data/LEGACY.md` 与 `docs/HANDOVER.md` §6.1。
- `backend/wrangler.toml` 的 `[assets]` 仍保留；`jellit-web` 与 Worker Route 切流尚未发生，按计划由切流任务处理。
- 回填端点、`backend/src/lib/legacy-config.ts`、`backend/src/db/` 与 `JNIFY_DATA_*` secrets 在回填核对完成后应删除；本任务按「保留唯一命名例外」保留它们。
- 生产冒烟的 Admin 检查已改为 `/admin/api/meta`，但未对生产实际运行；本地无生产凭据。
- Flutter 无法直接读仓库根 `site.json`，因此 `AppConfig.prodBackendBaseUrl` 仍需在切流时与 `site.json` 同步改一次；步骤已写进切流计划。
