# JellIt Edge Task 6：旧 Node 数据服务冻结与退役记录

## 状态

本地完成，未 push、未部署、未删除任何生产数据或卷。`data/` 冻结只读；部署流水线不再构建/启动/部署它；`backend/src` 只保留一个命名例外——退役前的一次性配置回填 `POST /admin/api/config/backfill`。

## 实现内容

1. **`data/` 冻结只读**
   - 新增 `data/LEGACY.md`：声明冻结状态、生产数据/卷保留、不迁移旧数据、唯一回填例外，以及「先回填 → 核对 `admin_config` → 再关停旧服务」的顺序。
   - `data/README.md` 顶部加冻结说明，并修正账号描述为 CausallyID。
   - `.github/workflows/deploy-backend.yml` 注释明确：本流水线不构建、不启动、不部署旧服务。
   - `backend/.dev.vars.example` 移除默认 `JNIFY_DATA_URL/KEY`，只保留回填窗口的注释示例。

2. **admin 旧接口删除**
   - 删除 `GET /admin/api/metrics/closure`、`GET /admin/api/costs` 及其 SPA 卡片、`loadMetrics` / `loadCosts`。
   - 删除 `restGet` 导入与两个看板实现；`makeDb` 只在回填中间件中调用一次。
   - 未匹配的 `/admin/api/*` 现在返回 JSON 404，不再回退到 SPA HTML。
   - 保留 `LEGACY_BACKFILL_ROUTE = '/api/config/backfill'`；只有该路径注入旧库客户端，`JNIFY_DATA_*` 缺失时端点返回 503。

3. **配置与文档**
   - `backend/wrangler.toml` 去掉把 `JNIFY_DATA_*` 当请求路径配置的表述，保留「仅回填、以 secrets 提供、回填后删除」的说明；`[assets]` 未动（切流任务负责移除）。
   - `backend/src/config.ts`、`backend/src/db/index.ts` 标注 LEGACY 用途。
   - `README.md` / `README_EN.md` / `docs/ARCHITECTURE.md` 改为 Worker + 每用户 DO + D1 + R2，并把旧服务写成冻结只读。
   - `docs/API.md` 删除已移除的两个看板端点，回填端点标为 LEGACY。
   - `docs/HANDOVER.md` §6.1 写明退役顺序与核对标准；`docs/QUICK_START.md`、`docs/devops/{SECRETS_REGISTRY,website-deploy,smtp,release,email-callback}.md` 同步。
   - `backend/scripts/smoke-production.ts` 的 Admin 冒烟从 `/admin/api/costs` 改为 `/admin/api/meta`，默认域名改为 jellit；CI backend job 不再安装 `data/` 依赖。

4. **用户可见文案**
   - Flutter 登录页、设置页、我的页、隐私说明、关于页与相关测试：PlutoKeating → CausallyID，官网 → `https://jellit.plutokeating.beer`，存储描述改为 DO/D1/R2。
   - 官网 Footer、隐私政策、深链回退页与测试同步；历史决策登记与内部工程标识（`jnify` 包名、数据库名、`data.jnify.plutokeating.beer`、仓库名）保留。
   - 前端文档与 `docs/devops/website-deploy.md` 的官方域名改为 jellit；jnify 只作为切流别名。

5. **边界测试**
   - `backend/test/legacy-boundary.test.ts` 重写为 Task 6 边界：请求路径无旧库引用；`/v1` 与业务服务无 `JNIFY_DATA` / `makeDb` / `restGet`；`backend/src` 只有 `config.ts`、`db/index.ts`、`lib/legacy-config.ts`、`routes/admin.ts` 四个文件出现旧库引用；admin 内 `makeDb` 1 次、`restGet` 0 次、`JNIFY_DATA` 10 次（全部属于回填例外）；已删端点 404、回填未配置时 503；部署流水线不启动旧服务；`data/LEGACY.md` 存在且写明冻结与回填顺序。

## 验证结果（本机实测）

```bash
cd backend
npx vitest run test/legacy-boundary.test.ts test/routes-store.test.ts
# Test Files 2 passed (2), Tests 41 passed (41)

npm test
# Test Files 29 passed (29), Tests 251 passed (251)

npm run typecheck
# tsc --noEmit，无输出，退出 0
```

```bash
cd frontend
flutter analyze
# No issues found! (ran in 0.8s)

TMPDIR=/home/pluto/.cache/opencode-tmp flutter test --no-pub
# 00:01 +24: All tests passed!
```

说明：本机 `/tmp` 的 per-user 配额在默认并发下会触发 `Disk quota exceeded (errno 122)`，导致 `widget_test.dart` 加载失败；换 `TMPDIR` 到 home 后默认并发 24 项全过。另用 `flutter test --no-pub --concurrency=1` 复跑也是 24 项全过，逐文件运行 9 个测试文件全部通过。

```bash
cd ..
git diff --check
# 无输出
```

额外检查（改动涉及官网文案与测试）：

```bash
cd website
npm test
# Test Files 7 passed (7), Tests 38 passed (38)

npm run lint && npm run build
# eslint 无输出；vite build 成功
```

## 仍未验证 / 剩余风险

- 未在真实 Cloudflare 生产执行 D1 迁移、回填或关闭旧服务；本任务只改代码、文档和本地测试。
- 回填必须先于旧服务关停：若先停服务，旧 `system_config` 无法再读。生产操作顺序见 `data/LEGACY.md` 与 `docs/HANDOVER.md` §6.1。
- `backend/wrangler.toml` 的 `[assets]` 仍保留；`jellit-web` 与 Pages/Worker Route 切流尚未发生，按计划由切流任务移除。
- 回填端点、`backend/src/lib/legacy-config.ts`、`backend/src/db/` 与 `JNIFY_DATA_*` secrets 在回填核对完成后应删除；本任务按「保留唯一命名例外」保留它们。
- 生产冒烟的 Admin 检查已改为 `/admin/api/meta`，但未对生产实际运行；本地无生产凭据。
