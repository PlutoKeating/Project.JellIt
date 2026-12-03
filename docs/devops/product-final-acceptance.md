# JellIt 最终产品候选：统一验收入口

状态：仅本地集成，尚未执行本轮验收。代码合并点 `b59b8ddcf547123f8e11f3b853269592d5411229`，三个父提交依次为：

- `192d530d110bd050f99c2f5c0f456d88b886a224`：发行读写与不可变 GitHub 归档。
- `2de094002f2085837adde747ede8eef74a19fdc2`：canonical Web 事项工作区、PKCE 返回与 scope 限制。
- `f31f41360de236f7fb4e6177ceff40408119cf9c`：固定版本的深色 / 晨光制品、管理页与现有 Flutter 外观。

官网主按钮整页进入同源 `/app`，浏览器重新取得这一路径的响应头。`/app/auth` 使用同一 Pages 根构建、主题脚本和选择器，仅由 Web 工作区处理授权返回。`/auth/verify` 只显示退役提示与下载入口。三者都不打开管理会话。旧分支说明中的“尚未合入主题”和“不计入 canonical Web”描述各自输入，本轮按下表一起验。

## 统一执行（尚未运行）

在候选根目录、干净工作树执行，记录 `git rev-parse HEAD`、命令退出码与跳过项目。Node 24 / npm 11、Python 3 + PyYAML、Flutter stable。仅使用临时本地绑定，不加载生产凭据。

```sh
set -e
git rev-parse HEAD
(cd website/public/design/bee7e7b && sha256sum -c ../../../design/upstream.sha256)
python3 website/design/build.py
git diff --exit-code -- backend/src/routes/admin-theme.generated.json frontend/lib/core/theme/palette.g.dart
(cd website && npm ci --include=dev && npm test && npm run lint && npm run build:pages)
(cd backend && npm ci --include=dev && npm test && npm run test:workers && npm run test:jellit-api && python3 -B scripts/releases/workflow_test.py)
(cd frontend && flutter pub get && flutter analyze && flutter test)
```

`build:pages` 是根路径构建；`test:jellit-api` 包含 typecheck、本地 Wrangler dry-run 和 workerd 验收。真实签名样包、bundletool、浏览器依赖及环境变量见[发行手册](official-android.md#本地复验)。未提供时只记短测试字节或已运行的子集，不计为签名包/浏览器通过。

在已构建 `website/dist` 后，从根目录启动**本机**静态站与业务 API，浏览器使用 `http://localhost:5173`，不使用 IP 地址或任意预览域作登录来源：

```sh
cd backend
npx --no-install wrangler d1 migrations apply DB --local --config wrangler.toml
npx --no-install wrangler dev --local --config wrangler.toml --port 5173 --var APP_ENV:development --var CORS_ORIGINS:http://localhost:5173
```

| 面 | 统一验收的判据 |
|---|---|
| 深链与外观 | 从首页进入、直接打开与刷新 `/app`、`/app/auth`、`/auth/verify`。两色下核对首屏、320px、不溢出、键盘焦点和主题跨页保留；记录脱敏截图。两个 `/app` 入口取到 HTML、根 `/assets/` 与 `/design/`；响应有 `no-store`、`no-referrer` 与路由 CSP。无参回调回到未登录态；旧提示不访问账号服务。 |
| 授权与持久化 | 用获准的专用测试账号走实际 CausallyID，不注入 token、session 或伪回调。只读能查看，不能创建或决定；读写按[事项核对表](canonical-web-app.md)取得真实回执。核对 `/v1/items` 为同源 JSON，不把 Pages 回退页面算成功。Web 不调用反馈写、行为流、admin 或发行写接口。切换外观不改变权限；`jellit.theme.v1` 只有 `dark` / `morning`，访问令牌和 ID token 不落 Web Storage，pending 仅在回调前存在。刷新保留外观但需重新登录。缺账号或授权则标阻塞，不以单测替代。 |
| 其他界面 | 按[外观制品清单](../../website/design/README.md)核对官网、下载、独立 admin 和现有 Flutter；没有管理员凭据或真实设备时仅记录未登录页或已运行设备。 |
| 发行 | 在临时发行绑定核对稳定/预览的实际下载字节、撤回、GC 与故障时无链接；公开 reader、受保护发布者与维护者撤回权限各自验证。不得使用真实 tag、签名密钥或生产桶代跑本地检查。 |

## 外部门（本轮未核验）

正式 `jellit-api` 的 Workers Builds Git 连接、目标分支与构建 SHA、正式 Pages 的同 SHA 构建、登记回调和授权账号、同源动态路由与绑定均缺本轮证据。DO 数据连续性、远端迁移与单写者、私有 R2、CI 分权凭据、Android 签名及真实 Actions 双目标重试另见 [API 接入门](jellit-api-builds.md)和[发行授权顺序](official-android.md#同一提交上线的授权顺序)。没有维护者独立授权，不推分支、不部署、不切路由、不迁移、不打 tag。记录只留 SHA、状态、脱敏画面和摘要，不留凭据、回调查询串或 HAR。

## 正式配置与启用顺序（待执行）

本表适用于正式 `plutokeating.beer` zone、已由 Pages 承载的 `jellit.plutokeating.beer`。生成物引用正式资源，不用于预览或隔离账号部署。先在获准的隔离环境用合成数据走完[委托与真实回调](delegation-acceptance.md)及[触达前核验](../contracts/sayit-action-verify-v1.md)，再由维护者按表逐项批准晋级。不得用生产签名事件删除真实账号做验收。

| 阶段 | 同一 `jellit-api` 新增的能力 | 启用条件与验收 |
|---|---|---|
| 无域 | 使用原 `wrangler.jellit-api.jsonc`；无 route、cron、verify binding，READY=0 | 保留原 Builds 命令。核对 `main` SHA、Worker/DO 命名空间与同名 D1、两个私有桶。 |
| `release` | 仅 `/api/releases/*`、`/api/internal/releases/*`、`/health`；cron 仍空、READY=0 | 先配置发行专桶 `RELEASES`，不与 `JELLIT_OBJECTS` 混用；先保护 publisher 入口并设置独立 `PUBLISH_TOKEN` 与 `WITHDRAW_TOKEN`。CI 仅拿发布权；不授予云端写权限。按发行手册验签包、条件写、撤回；匿名读 channels/文件，匿名写拒绝，`/health` 为 Worker JSON。 |
| `api` | 再接 `/v1/*`、`/api/auth/events` 与私有 `SAYIT_ACTION_VERIFY`；cron 空、READY=0 | 先部署含 `SayItActionVerify` 的 `sayit-api` 及所需数据绑定；同一受信 CF 账号、两端同 issuer，SayIt 的 `JELLIT_VERIFY_PEER_ISSUER` 等于该 issuer。不同账号或服务身份不明就停，不改绑默认入口。业务切换前落实备份、迁移、同一权威数据和单写者；协调旧客户端去向，不让旧新 DO 并行写入。核对第一方 claim、取消后不提醒、委托 reader 无投递和反馈权、未登录事项返回 401 JSON、删除事件签名/受众隔离。READY=0 时合法事件可持久化并回 503。 |
| `consumer` | 再启用 `*/15 * * * *`，READY 仍为 0 | 另行批准；先停旧消费者（含手动消费入口的调用），核清积压归属和回滚负责人，只允许一个消费者。核对调度实际触发、正确命名空间、回执从 scheduled 到 complete，失败保留 pending。 |
| `ready` | 保持同一 cron，`DELETION_CONSUMER_READY=1` | 确认上一行消费者健康并获批，才让已持久化的合法事件回 202；202 不证明清理已完成。回退先下调 READY，需停止消费时退到 `api` 并核实 cron 确已移除；不自动恢复旧写者。 |

**同一次本地验收**：在上方统一执行完成、`backend` 已安装锁定依赖后运行下列命令。生成器只读无域基线，在其旁写忽略的 JSON；不会发布。核对四份 JSON 的路由、service/entrypoint、cron 与 READY 逐行对应上表，且 Worker 名、D1/DO/R2、登录/删除受众、`workers_dev=false` 和 `preview_urls=false` 不变。对比有差异即停。

```sh
cd backend
set -e
for stage in release api consumer ready; do
  node scripts/render-jellit-rollout.mjs "$stage"
  cfg="wrangler.jellit-rollout.$stage.json"
  cat "$cfg"
  npx --no-install wrangler deploy --config "$cfg" --dry-run --outdir "dist/rollout/$stage"
done
```

**正式命令（仅授权后的 Workers Builds）**：继续用现有 `backend` root、同一 Git 连接和原 Build command。Deploy command 仅在批准晋级时改为下行，`JELLIT_ROLLOUT_STAGE` 为该 Builds 生产构建变量，逐次设成表中一个阶段；无参数/未知值停止。不要在本机、PR、Pages 或 Actions 运行，不设 Wrangler `--env` 或第二个 Worker。构建身份只授权目标 Worker 脚本/绑定所需权限及目标 zone 的 route 编辑；不授账号管理、DNS 写、其他 zone、R2 内容或远端迁移权限。

```sh
node scripts/render-jellit-rollout.mjs "$JELLIT_ROLLOUT_STAGE" && npx --no-install wrangler deploy --config "wrangler.jellit-rollout.$JELLIT_ROLLOUT_STAGE.json"
```

核对生效的 route 与绑定、构建 SHA、调度及回执，不以 dry-run 作线上证明。所有阶段均不注册 `/admin*`、`/*`、`/api/*` 或自定义域；管理员需独立受控入口。`/app`、`/app/auth`、`/auth/verify`、主题制品和下载页仍由 Pages 从受审 Git 提交构建，不手工上传。检查静态深链返回 HTML，动态请求返回预期 JSON/文件且不重定向。最后按[地址切换步骤](cutover.md)准备客户端变更；不可将新地址提前带入仍在运行的正式构建。
