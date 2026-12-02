# JellIt Web 候选：事项与决定

`/app` 可登录、查看本人事项、展开详情，并在获得写权限时托付和决定。`/app/auth` 单独接收 CausallyID 返回；`/auth/verify` 保持旧邮件提示，不参与换票。此记录描述本地候选，不证明官网、Worker 路由或生产授权已验收。

## 身份和数据契约

- 使用公共 SPA 客户端 `jellit-web`，不持有客户端密钥。SDK 来源：陆吾官方 `skills/causally-id` 的 `spa` 分发（版本 `0.1.0`，源码快照 `01509bca3c85448057b7d98e834f3536c74cd517`）。`website/src/app-client/causally-id/` 仅含公开浏览器 SDK 及其声明；JS 只加 lint 全局名注释，声明按 `.mjs` 改为 `.d.mts` 并将通用声明值收窄为 `unknown`。不运行时拉外站脚本。
- 账号服务 `https://id.causally.xyz`；仅允许 `https://jellit.plutokeating.beer/app/auth` 和 `http://localhost:5173/app/auth`。普通登录申请 `openid jellit.items.read jellit.items.write`，只读登录不申请写。没有 `offline_access`。整页跳转，PKCE S256；每次返回消费本标签页 pending，清理地址栏，检查 state、nonce、ID token 的 issuer、audience、exp。访问令牌、ID token 与事项只保存在内存，整页刷新需要重新登录。
- [旧说明](../API.md)将 Web 概括为只读。陆吾登记清单包含事项读写；[Worker](../../backend/src/lib/causally.ts)对请求验签、检查 `scp` / `scope`，并由鉴权中间件检查删除墓碑。前端取请求范围、访问令牌声明和换票响应 scope（如有）的交集，控制展示，不能替代 Worker。无读权限不拉取事项；无写权限不显示托付和决定。
- 列表 `GET /v1/items` 返回数组。详情展开列表内同一行的原文、期限、理由，不虚构单项 GET。创建 `POST /v1/items/capture` 发送 `raw_text`；决定 `POST /v1/items/:id/decision` 使用 `now/later/rescue/drop`。页面显示服务端消息，随后重新读取列表；结果不明不会自动重试写请求。`later` 的当前存储状态为 `parked`，不宣称事项已完成。
- 独立评分/评论接口 `POST /v1/feedback` 要求 `jellit.feedback.write`，不在该 SPA 登记范围。本页仅显示决定回执与事项状态，不提供行为反馈写入、行为流、跨产品托付、附件或管理入口。
- 401 或账号 410 清除本页会话和数据；主动退出先移除工作区，向签发方吊销令牌并跳转 CausallyID 的退出确认。吊销或跳转失败时只报告本页退出，不宣称共享会话已结束。回调与业务请求不记录令牌、不跟随第三方重定向。页面应保留路由级 CSP、`no-store` 和 `no-referrer`。

## 真正可用的前置

1. Pages 从根路径构建（`cd website && npm ci && npm run build:pages`），直接打开 `/app/auth` 仍加载根 `/assets/`，两个入口均返回应用。主题由同一站点的语义 token 提供；完整深色/晨光切换需合入已批准的主题制品。只部署静态页不能登录并读取数据。
2. 同源 `/v1/*` 到 `jellit-api`，不能落入 Pages 的 200 HTML 回退。Worker 要有正确 issuer、客户端白名单、Host、D1 迁移（含删除墓碑）和每用户 DO 等绑定，见[API 接入说明](jellit-api-builds.md)。不能用旧域或任意第三方 API 兜底。
3. 已登记的来源能发现 issuer、换票和吊销。未登记的预览域无法走真实登录。真实可用性必须在获授权的隔离环境以专用合成账号验收，不使用真实用户数据、凭据或生产授权更改。本机可用根路径的 Pages 构建产物和 `backend/wrangler.toml` 的静态绑定，准备本机 D1 后以 `npx wrangler dev --local --port 5173` 提供整站（开发 Host、正确 issuer）；Vite 单独启动没有 `/v1/items` 代理。

## 最终验收场景（待执行）

自动场景：`cd website && npm test -- __tests__/app-client.test.tsx`，仅使用合成 SDK 换票响应与 Worker 形状响应；另运行 `npm run lint && npm run build:pages`。这些检查不能证明线上登记、路由与交互已通。

| 场景 | 操作与验收证据 |
|---|---|
| 登录与返回 | 从 `/app` 发起；核对目的地、client、精确回调、S256、state、nonce；拒绝授权或无 pending、错误 state、过期事务不得换票；错误 nonce 不得发业务请求。有效返回只交换一次且 URL 不留 code。`/auth/verify` 不请求 issuer。不要保存含请求头、查询串或令牌的 HAR。 |
| 空、加载、详情 | 延迟列表时可见加载；`[]` 才显示空态。以两条不同合成事项展开核对原文、理由和期限。HTML 200、503、断网、无效 JSON 均显示可重试错误，不算空或成功。 |
| 按授权操作 | 只读登录与被收窄为只读的普通登录：可看详情，无写控件和 POST；无读权限不读取。读写账号从空态托付，核对写回执和刷新后的记录；分别用独立事项作四种决定，核对 server 消息与持久状态。写失败/无效回执保留草稿、无成功提示；已确认写入后刷新失败须将回执与读取错误分开显示。无 `/v1/feedback` 调用。 |
| 失效和隔离 | 加载列表及写入时分别返回 401、410；回登录态，清除事项/详情/草稿，410 明示已删除。过期、前进后退缓存、登出再换合成账号不得显示上一人的内容。吊销失败时提示共享退出未确认。 |
| 主题与路由 | 主题集成后核对默认深色，切晨光、刷新仍保留，320px 可操作，键盘焦点可见。浏览器验证两个深链、路由级响应头、同源业务调用和退出返回。不要对真实账号执行删除。 |

尚未覆盖：原生端、英文本地化、离线与后台提醒、令牌刷新、评分评论或完整行为历史。网站导航/下载/发布链与共享账号页面不在本改动内。
