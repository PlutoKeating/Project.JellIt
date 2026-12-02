# 快速开始（QUICK START）

前置：Node.js 24、Flutter SDK（stable）；不需要任何外部数据库。生产环境密钥见 `docs/devops/SECRETS_REGISTRY.md`。

## 旧数据服务（冻结只读）

`data/`（旧 jnify-data）不再参与日常开发，部署流水线也不启动它。只有执行退役前的一次性配置回填时才临时启动：

```bash
cd data
npm ci
npm run dev                     # 仅回填窗口需要：http://127.0.0.1:8789
```

状态、数据保留与退役顺序见 [`data/LEGACY.md`](../data/LEGACY.md)。

## 后端（Cloudflare Worker）

```bash
cd backend
npm ci                          # 安装依赖
cp .dev.vars.example .dev.vars  # 默认不需要旧数据服务；回填时才临时填 JNIFY_DATA_*
npx wrangler d1 migrations apply jellit --local  # 建本地 D1（deleted_subs 等，否则鉴权请求 503）
npx wrangler dev                # 本地起 Worker（http://localhost:8787；DO / D1 / R2 本机模拟）
```

- `.dev.vars.example` 里 `APP_ENV=development`：覆盖 `wrangler.toml` 的生产值，否则 Host 白名单会拒绝 `localhost`。生产（`APP_ENV=production`）只接受 `ALLOWED_HOSTS`，不接受 localhost。
- Host：`jnify.plutokeating.beer` 是当前线上主机；`jellit.plutokeating.beer` 是切流目标，DNS/Route 就绪前不要当默认地址。切流后从 `ALLOWED_HOSTS` 删除 jnify。
- 业务接口要 CausallyID 账号的访问令牌（issuer 由 `CAUSALLY_ISSUER` 配置，生产 `https://id.causally.xyz`）。本地调接口最省事的办法是用 App 登录后发请求；自动化测试见下方「验证清单」，用本机假 JWKS，不需要真账号。

**部署（生产）**：push `main` 且改动 `backend/**` → GitHub Actions 先应用 D1 迁移，再 `wrangler deploy` 到
当前线上 `https://jnify.plutokeating.beer`；切流目标 `https://jellit.plutokeating.beer`，DNS/Route 就绪后切换。亦可 Dashboard → Actions → Deploy Backend → Run workflow 手动触发。旧数据服务不在部署路径里。

## 前端（Flutter）

```bash
cd frontend
cp .env.example .env    # 可选：覆盖 BACKEND_BASE_URL（如指向本地 wrangler dev）等；登录固定用 CausallyID 账号
flutter pub get
flutter run
```

> 提示：iOS 需 macOS（`flutter build ipa --no-codesign` 仅产 xcarchive）；Android `flutter build apk --release` 侧载安装；
> 正式安装包从 GitHub Releases 下载（不是从仓库 build 目录分发）。

## 官网（React 落地页）

- 源码：`website/`
- 本地预览：`cd website && npm ci && npm run dev`
- 构建：`cd website && npm run build`（产物 `website/dist/`）
- 生产域名：当前线上 **https://jnify.plutokeating.beer**；切流目标 **https://jellit.plutokeating.beer**（与接口同一个 Worker，push `main` 自动发布）；部署与切流见 `docs/devops/website-deploy.md`、`docs/devops/cutover.md`。

## 验证清单

- 登录（CausallyID 账号：邮箱验证码 / 通行密钥 / GitHub，第一次用自动建账号）→ 录入 → 决策 → 登出。
- 「我的」页改昵称走 `GET/PUT /v1/me/profile`（昵称非唯一）；邮箱、通行密钥、关联 GitHub 在设置页「CausallyID 账号」点开的账号设置页里管理；「删除我的数据」只删 JellIt 的数据。
- 冻结数据服务测试（仅回归保护）：`cd data && npm test && npm run typecheck`。
- 后端测试：`cd backend && npm test && npm run typecheck`；真实 DO/D1/R2 运行时用 `npm run test:workers`。CI 自动执行。
- 生产只读冒烟：`cd backend && npm run smoke:production`；提供 `ADMIN_USERNAME/ADMIN_PASSWORD` 与 `SMOKE_REQUIRE_ADMIN=1` 时同时验证 Admin 登录、会话、文档和元数据接口。

## 生产运维速查

- 当前工作状态、最新验证记录和未完成项：`docs/HANDOVER.md`。
- 查 CI/部署/冒烟：`gh run list --limit 20`；查某次失败：`gh run view <run-id> --log-failed`。
- 后端部署：`backend/**` 推入 `main` 自动触发 `Deploy Backend`。官网部署：`website/**` 推入 `main` 自动触发 `Deploy Website`。
- 生产冒烟：每日 UTC 01:17（北京时间 09:17）自动运行，也可手动运行 `Production Smoke`；包含公开端点、Admin 只读链路和 Android 安装启动。
- Admin 凭据轮换：先更新 GH Secrets，再运行 `Configure Worker Secrets (Ops)`（`confirm=YES`），最后手动运行 `Production Smoke`；真值不入库。
- 密钥名称、所属系统和轮换规则：`docs/devops/SECRETS_REGISTRY.md`。发布、官网与告警邮件分别见 `docs/devops/release.md`、`website-deploy.md`、`smtp.md`；旧数据服务的冻结与退役见 `data/LEGACY.md`。
