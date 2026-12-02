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
