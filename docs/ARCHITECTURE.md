# 系统架构

JellIt（旧名 J-nify；工程标识保持 `jnify`）采用「Flutter 客户端 + Cloudflare Worker 后端 + 每用户 Durable Object + D1 + R2 + CausallyID 账号」架构，前后端通过 REST API 通信。旧 Node 数据服务 `data/` 已冻结只读，不参与新写入与部署，只保留退役前的一次性配置回填。完整设计见 [`SPEC.md`](SPEC.md)（§5 架构思维导图、§6 数据模型 ER、§7 模块与接口）。

## 产品归属与行动写者边界

JellIt 是 eWave 产品系列的行动端，与 SayIt、GleanIt、eWave Core 并列：

- **SayIt** 拥有原始记录、来源与子树快照；用户本人的待办与行动承诺可以自动托付给 JellIt。
- **JellIt** 拥有行动事项、机会窗口、触达、决定、节奏与行动结果，是已托付事项的唯一行动写者与唯一主动提醒者。Jennifer 的人格、对话方式与私有记忆（`agent_memories`）留在 JellIt，不随连接迁出。
- **GleanIt** 拥有长期人格 / 记忆治理与宿主供给；只经授权读取 JellIt 的行为结果，不拥有 Jennifer 的可写人格。

行动链（SayIt → JellIt → SayIt）、结构链（SayIt → GleanIt）与行为链（JellIt → GleanIt）属于已批准的产品系列设计，**尚未实现**；本文其余部分描述的是当前已实现的单产品架构。账号映射与 GleanIt 路由按产品系列架构执行：三产品统一使用 CausallyID 的 `issuer` / `sub`；每条 GleanIt 连接显式绑定一个 `agent_id`。JellIt 的 scope 与客户端标识用 `jellit.*`（`jellit-app` / `jellit-web`）；工程标识（`jnify-data`、包名、数据库名、历史 URL 与仓库名）不随公开品牌改名。

## 总览

```
[ CausallyID 账号 id.causally.xyz ]（OIDC；邮箱验证码 / 通行密钥 / GitHub，没有密码）
    ▲  flutter_appauth：授权码 + PKCE，拿访问令牌（JWT）与刷新令牌
    │
[ Flutter 前端 frontend/ ]
    │  REST(JSON) + Authorization: Bearer <访问令牌>
    ▼
[ Cloudflare Worker 后端 backend/ ]   （TS + Hono；同时托管官网静态资源）
    │  jose 按 CAUSALLY_ISSUER 的发现文档 + JWKS 验签 + 检查 scope
    │  USER_HUB.get(idFromName(sub))
    ├──▶ [ 每用户 Durable Object · SQLite ]  事项 / 窗口 / 触达 / 决定 / 行为事件 / outbox
    ├──▶ [ D1 ]  账号 / 设备 / 到期索引 / 对象索引 / 配置 / 删除墓碑
    └──▶ [ R2 ]  附件与导出（私有桶）
```

- **前端**：Flutter（`frontend/`），flutter_appauth 登录 CausallyID 账号；当前线上地址 `https://jnify.plutokeating.beer`，切流目标 `https://jellit.plutokeating.beer`（步骤见 `docs/devops/cutover.md`）。
- **后端**：Cloudflare Worker（`backend/`），TypeScript + Hono。新 API 使用 Git Workers Builds；不自动执行远端 D1 迁移。
- **数据层**：每用户 `UserHub` Durable Object 是领域状态与行为事件的唯一写者；D1 只放跨用户索引、删除墓碑与管理元数据；R2 放附件与导出。旧 jnify-data（`data/`）冻结只读，见 [`data/LEGACY.md`](../data/LEGACY.md)。

## 前端（Web）

独立的 canonical Web 入口见 [Web 事项流程](devops/canonical-web-app.md)：`/app` 使用同源 Worker，`/app/auth` 完成授权码换票。Web 客户端可申请事项读写，也可申请只读；下文的 Web 只读描述仅适用于只读令牌。浏览器不继承下述原生客户端的离线与刷新令牌策略。

## 前端（Flutter）

- `core/config/` — `AppConfig`（dotenv 读 `.env`；`prodBackendBaseUrl` 为生产默认值）+ `Env` 常量。
- `auth/` — `Account` 用 flutter_appauth 打开 CausallyID 登录页。原生公共客户端 `jellit-app` 走授权码 + PKCE，回调 `xyz.causally.jellit://auth`，请求 `openid profile email offline_access jellit.items.read jellit.items.write`。令牌存 flutter_secure_storage，访问令牌快过期时静默刷新。`AuthGate` 随本机登录状态切换 Login/HomeShell；退出登录不结束 CausallyID 浏览器会话。
- `core/api/` — `ApiClient`：注入 `Authorization: Bearer <访问令牌>`；401 → 清掉本机登录状态（回登录页），410（账号已删除）→ 清掉本机登录状态并提示「账号已删除/已注销」。
- `services/` — `ApiService` 封装 `/v1/...`（capture/now/items/decision/guardrails/signals）。
- `models/` — `ItemCommitment`（含 const 构造器与 `options` 字段）。
- `screens/ + widgets/` — `现在/全部/我的` 三视图；焦点卡按后端 options 渲染（含 rescue）；录入分类 chips+期限；Toast 顶部 pill（SPEC §3.5）；护栏真实读写。`HomeShell` body 包 `SafeArea` 避开刘海/状态栏；`我的` 页含资料卡（昵称+邮箱）+ 设置入口，`SettingsScreen`：改昵称、「CausallyID 账号」（点开账号设置页管理邮箱、通行密钥、关联 GitHub）、「删除我的数据」（只删 JellIt 的数据）；「隐私说明」「关于」用 `ExpansionTile` 默认折叠。
- **资料/昵称**：昵称存每用户 DO 的 `meta` 表（**非唯一**），App 不直接连数据面，读写经后端 `GET/PUT /v1/me/profile`；邮箱从 ID 令牌里读，只用于显示，改邮箱在 CausallyID 账号设置里做。
- **会话**：访问令牌 1 小时，刷新令牌 30 天（滑动）；刷新失败（`invalid_grant`）或后端 401 时清掉本机令牌回登录页。不再有邮件确认 / 重置链接与 App Link（原 Supabase 邮件回调已废弃，见 `docs/devops/email-callback.md`）。

## 后端（Cloudflare Worker）

| 模块 | 职责 |
| --- | --- |
| `src/do/` | 每用户 `UserHub` Durable Object：SQLite schema、事务（capture/updateItem/deleteItem/openWindow/createNudge/decide/feedback/…）、事件与 revision |
| `src/store/` | 路由使用的 `UserData` 适配层，统一转发到该用户的 DO |
| `src/meta/` | D1 跨用户索引与元数据（账号、设备、到期窗口、对象索引、用量、删除积压） |
| `src/storage/` | R2 附件与导出对象（私有桶，键 `u/<sha256(sub)>/...`） |
| `services/` | capture / window-engine / escalation（频控：安静时段+窗口去重）/ brain（模板降级 stub）/ decision-feedback / context / orchestrator（晚点冷却 + 全 defer 抑制 nudge）/ **rhythm（节奏策略，agent 可写）** / **agent（Jennifer harness + MCP 风格工具集）** |
| `routes/` | 业务端点 + **`/admin`（管理面板 SPA + API）** + **`/v1/jennifer/chat`** + **`/v1/metrics/events`** + **`/v1/attachments`** + **`/v1/me/export`** |
| `lib/` | auth（CausallyID 发现文档 + JWKS 验签、scope 检查、删除墓碑 410；无 `users` 表）、privacy scope、rate-limit（进程内）、audit（日志）、**admin-auth（会话）**、**llm（多 provider 网关 + models.dev）**、**alerts（GitHub Issues + SMTP）**、**config-store（D1 admin_config 热加载）** |
| `src/db/` + `src/lib/legacy-config.ts` | **LEGACY**：只服务退役前的一次性配置回填（读旧 `system_config`）；请求路径不经过这里，回填后删除 |

**身份与授权**：CausallyID 签发 JWT 访问令牌 → Worker `jose` 读 `CAUSALLY_ISSUER` 的发现文档、按 `jwks_uri` 验签（模块级缓存），只接受 `CAUSALLY_CLIENT_IDS` 里的 `jellit-app` / `jellit-web`，`sub`=账号编号（UUID）；每用户数据在 `USER_HUB.idFromName(sub)` 的 Durable Object 中，D1 只存 `sub_hash`，没有 `users` 表；`pending_deletions` 为定位 `idFromName(sub)` 暂时保留原始 `sub`，消费者完成后删除整行。事项读接口（GET）要 scope `jellit.items.read`，改动要 `jellit.items.write`：`jellit-app` 两项都有，`jellit-web` 只有读。行为流读取要 `jellit.behavior.read`，投递写要 `jellit.behavior.write`，反馈写要 `jellit.feedback.write`；行动合同 GET 要 `jellit.handoff.read`，写要 `jellit.handoff.write`。三组 scope 互不继承，只读消费者不能伪造投递或反馈。账号删除走 RISC：`POST /api/auth/events` 校验 `secevent+jwt`（ES256、`account-purged`、`jti`），在同一个 D1 batch 里写 `deleted_subs`（只存 `sub_hash`）、`pending_deletions`（暂时保留原始 `sub` 与 `jti`）与删除 capability 回执 `deletion_receipts`（`state=scheduled`，只存 `sub_hash/deleted_at/kind/version`）；只有 batch 提交且 `DELETION_CONSUMER_READY=1` 才回 202，否则任务已持久化但回 503 `deletion_not_ready`，由平台重试，不声称 DO/R2 已清理。之后该 `sub` 的鉴权请求 410；生产缺 D1、或 `deleted_subs` 表不可用（未迁移/查询失败）时鉴权请求 503，不静默跳过墓碑。Task 8 消费者完成清理后把 `deletion_receipts.state` 推进到 `complete` 并删除 pending 行；清理失败保持 `scheduled`，不谎报完成。重放事件会重建该行，但 `deleted_subs` 继续阻断访问。`GET /v1/behavior/deletion/{sub_hash}` 不需要访问令牌，只读 D1 capability，账号 410 或 DO 清空后仍保留。Host 只接受 `ALLOWED_HOSTS`（过渡期 `jellit.plutokeating.beer` 与 `jnify.plutokeating.beer`），非生产另放行 localhost/127.0.0.1；CORS 按 `CORS_ORIGINS` 限制浏览器来源。客户端只持有 CausallyID 访问令牌，不持有任何 D1 / R2 / DO 凭据，不能绕过 Worker 读写数据面。

### v0.2.0 新增：admin 管理面 / Jennifer agent / 执行层本地优先

- **admin 面板**：同域 `/admin` 单页应用 + `/admin/api/*`。登录凭据来自 CF 环境变量（`ADMIN_USERNAME`/`ADMIN_PASSWORD`/`SESSION_SECRET`），HMAC 签名 session cookie。LLM 配置（多 provider / 多 key / 多模型 / 模型级尝试顺序）存 D1 `admin_config` 表（JSON + version；旧 jnify-data `system_config` 用 `/admin/api/config/backfill` 一次性导入），Worker 内 TTL 缓存 + PUT 主动失效 → **保存即热加载**；models.dev 公开 API 提供**供应商下拉点选录入（字典序，自动带出 id/名称/Base URL）、按供应商过滤的模型模糊搜索点选添加、key/模型动态 chip 列表（每项独立删除）、模型尝试顺序列表（`providerID/modelID` 条目，＋/− 增删 + 拖拽排序，保存时自动剔除已失效条目）**（同时保留手填）。告警阈值配置同面板；旧闭环率/成本看板随 jnify-data 退役删除。
- **Jennifer agent**：`POST /v1/jennifer/chat` 工具调用循环。工具集按 MCP 风格 JSON Schema 定义：事项 CRUD、节奏策略读写（`rhythm_policies`）、护栏读写、话术/兜底草稿、静默。LLM 调用按 admin 配置的 provider/key/model 优先级依次尝试，失败自动切换；无可用 LLM 时诚实报错，不做硬编码兜底话术。system prompt 含品牌人设与**参考话术列表（仅参考、非强制）**、真实性红线（无信号不得编造理由）、真实动作二次确认。
- **执行层本地优先**（Q3/Q8 定案）：原始信号（屏幕使用/日历/天气/位置）只在 App 本地处理，不上传；App 本地窗口引擎驱动本地通知；云端仅存事项/决策/策略与匿名指标。`/v1/signals` 保留但 App 不再调用。
- **频控（Q1 定案）**：移除 `max_nudge_budget` 硬门；保留安静时段（按每用户 DO `meta` 里的时区）与窗口级 nudge 去重（同 `window_id` 已有 nudge 则复用）；冷却/节奏由 Jennifer 通过 `rhythm_policies` 管理（初始默认：账单 10/3 天、退货 3/5/1 天、作业 10/5/3 天、无死线同理由冷却 72h）。
- **指标与告警**：匿名行为事件与用量（不含正文）写入每用户 DO 与 D1 `usage_log`；告警双通道 = GitHub Issues（`GH_PAT`，最小权限）+ SMTP 邮件（`SMTP_HOST/PORT/USER/AUTH`），阈值经 admin 配置。

### v0.3.0 新增：Jennifer agent 完整实现（官方文档集 / 结构化记忆 / 流式 / 撤销 / 管理面）

- **官方文档集（`agent_docs` 表）**：identity 人设 / workflow 工作流程规范 / tools 工具与使用规范三件套 + 任意自定义/skill 文档；admin 面板在线增删改、排序、启停，保存即热重载（`config-store` 同款 TTL + 显式失效）；system prompt 按 `identity → workflow → tools → custom/skill → 时间上下文 →（新会话）用户记忆文档` 装配。
- **MCP 风格上下文**：`/v1/jennifer/chat` 接收 `context`（设备本地日历/天气/usage/窗口摘要**完整原文**），服务端不落库、不记日志，原样拼入本轮 prompt；`history` 服务端白名单（仅 user/assistant）阻断 prompt 注入。
- **结构化记忆（`agent_memories`）**：用户级（FK 级联），类型 preference/fact/event/lesson，agent 经 `memory_read/write/delete` 工具主动沉淀；`buildUserMemoryDoc` 编译为「用户记忆文档」，新会话随文档集注入一次。
- **工具集扩展**：guardrails_set（写护栏）、feedback_read（决策/投诉聚合）、steps_get/set（拆解）、memory 三件套、draft_generate LLM 化（兜底/问候语/拆解草稿，降级回模板并标 degraded）；items_delete 需 `confirm: true` 二次确认。
- **数据改动留痕与撤销**：每次实际改动写 `agent_action_logs`（before/after 快照）；`POST /v1/jennifer/undo` 按逆操作还原（24h 保留期）；前端把改动渲染为**活跃会话内**的卡片 + 一键撤销（纯前端、不落库、不进 LLM 上下文，退出即失效）。
- **流式输出（SSE）**：`stream: true` 时返回 `text/event-stream`（start/tool/delta/done/error）；LLM 网关支持 OpenAI 兼容流式接口（`stream: true` + SSE 解析），失败仍按顺序切换。
- **节奏下发**：`GET /v1/rhythm` 供本地执行引擎按类目拉取 agent 写入的 `rhythm_policies`（替换本地硬编码 72h 冷却，P2 真正生效）。
- **可观测/成本**：`agent_call_logs`（每用户 DO）记录每次 LLM 调用（provider/model/ok/degraded/延迟/tokens）；admin 提供 LLM playground；告警自动评估维持手动测试通道（R6 本期不做）。
- **admin 扩展**：文档管理、用户记忆查看/删除、playground（`/admin/api/docs|memories|playground`）。

## 数据面（DO / D1 / R2）

- **每用户 Durable Object（`USER_HUB`）**：`USER_HUB.get(idFromName(sub))` 是事项、窗口、触达、决定、行为事件、来源链接、游标与 outbox 的唯一写者。表见 `backend/src/do/schema.ts`；领域事务在同一个 SQLite 事务里写状态 + 事件 + revision + outbox，transaction 内先查 event_id 再写领域，重放返回原结果、同 ID 不同内容冲突。
- **D1（`DB`，库 `jellit`）**：只放跨用户索引与元数据——`accounts`、`devices`、`due_windows`、`object_index`、`usage_log`、`admin_config`、删除墓碑 `deleted_subs` / `pending_deletions`、删除 capability `deletion_receipts` 与删除屏障。D1 不存标题、正文、理由或 payload。迁移在 `backend/migrations/`。
- **R2（`JELLIT_OBJECTS`，私有桶）**：附件与导出对象，键 `u/<sha256(sub)>/<kind>/<contentId>`，不含原始 `sub`、文件名或正文；账号删除按 `object_index` 枚举，不靠对象键反查用户。
- **删除消费者（Task 8）**：`services/deletion-consumer.ts` 消费 `pending_deletions`：设置/确认 barrier → 清空 DO 领域表 → D1 `object_index`/设备/到期窗口 → R2 对象（按 `object_index` 枚举，重复到键集稳定）→ 校验 DO 为空 → `deletion_receipts.state=complete` → 清除匹配 token 的 barrier → 删除 pending 行。隐私删除与用户硬删除会在同一事务清除事项正文、`decisions.reason`、`feedback.comment` 与来源绑定；失败保留 pending 与 `scheduled`，上传继续被 barrier 拒绝。Worker `scheduled` handler 每 15 分钟自动运行；管理员入口 `POST /admin/api/deletions/consume`。
- **备份/恢复（Task 8）**：DO `exportDump()`/`importDump()` 导出/恢复全部领域表（含 `meta` 的 handoff 绑定、用户编辑所有权与墓碑）；导入保留当前 DO 的 handoff 墓碑与 `item_deleted:*` 硬删除墓碑，旧备份不会复活已删除正文/理由/评论；fresh DO 没有本地硬删除墓碑，管理员恢复仍需 D1 账本补齐。D1 用 `wrangler d1 export/execute`，R2 清单来自 `POST /v1/me/export`，恢复用 `restoreAccountObject` 只写仍存活、哈希匹配、无 `deleted_subs`/barrier 的索引行；管理员入口 `POST /admin/api/accounts/:userId/dump|restore` 与 `.../objects/restore`。D1 恢复走新库切换绑定并重放当前 tombstone 表，不直接覆盖非空库。Runbook：[`docs/runbooks/restore.md`](runbooks/restore.md)。
- **LEGACY（`data/`）**：旧 Node 服务冻结只读，不接收新写入、不在部署路径里。唯一保留的入口是 `POST /admin/api/config/backfill`：退役前把旧 `system_config` 的 `llm` / `alerts` / `agent_docs` 导入 D1 `admin_config`。`JNIFY_DATA_*` 只作为该端点的 Worker secrets 存在；核对 `admin_config` 后删除。详见 [`data/LEGACY.md`](../data/LEGACY.md)。

## 安全

- **数据访问**：客户端只拿 CausallyID 访问令牌；Worker 对每个请求核对令牌 `sub`，再用 `idFromName(sub)` 取该用户的 DO。D1 只存 `sub_hash`，R2 键用 `sha256(sub)`。App 与其他客户端不持有 D1 / R2 / DO 凭据，不能绕过 Worker 访问数据面。
- **存储如实说明**：事项、决定、记忆、节奏策略存在每用户 Durable Object（Cloudflare 的 SQLite）里；D1 只有索引与元数据，R2 只有附件。Jennifer 用模型时要看到事项内容，GleanIt 的运行时在用户授权后也要能读。原始信号（日历 / 天气 / 位置 / 使用情况）只在设备上处理。旧服务器上的历史数据留在冻结卷中，不再接收新写入。
- **账号**：由 CausallyID 保存邮箱、登录方式（没有密码；通行密钥只存公钥）与登录记录；JellIt 不保存任何登录凭据。
- 密钥纪律：运行期 secrets 只存 CF Worker secrets 与本地 `.dev.vars`；旧 `JNIFY_DATA_KEY` 只服务回填并随退役删除；App 不含任何服务端密钥；APK 不含 `.env`。

## 配置与部署

- **后端**：D1 绑定 `DB`（库 `jellit`）、R2 绑定 `JELLIT_OBJECTS`、DO 绑定 `USER_HUB`；vars：`CAUSALLY_ISSUER`（生产 `https://id.causally.xyz`）、`CAUSALLY_CLIENT_IDS`（`jellit-app,jellit-web`）、`CORS_ORIGINS`、`APP_ENV`、`ALLOWED_HOSTS`（过渡期 `jellit.plutokeating.beer,jnify.plutokeating.beer`）、`DELETION_CONSUMER_READY`（生产默认 `0`，Task 8 消费者就绪后改 `1`）；secrets：Admin/SMTP/LLM/GitHub/天地图，以及仅回填用的 `JNIFY_DATA_URL` / `JNIFY_DATA_KEY`。本地 `.dev.vars`（gitignored，见 `backend/.dev.vars.example`，其中 `APP_ENV=development` 让 localhost 可用）。绑定清单见 `deploy/cloudflare/jellit/bindings.md`。
- **旧数据服务**：`data/` 冻结只读；生产数据与卷保留。退役顺序：先跑回填、核对 `admin_config`、再关停服务，见 [`data/LEGACY.md`](../data/LEGACY.md) 与 `docs/HANDOVER.md` §6.1。
- **部署**：[Workers Builds](devops/jellit-api-builds.md) 仅发布无域 API；Pages 单独构建。旧实例继续服务。CI 门禁另跑 test/typecheck（含冻结数据服务与真实 Worker 运行时测试）。
- **官网**：与接口同一个 Worker 托管（Worker 静态资源：`wrangler.toml` 的 `[assets]` 指向 `website/dist`，单页应用回退；`/v1/*`、`/admin`、`/health` 先进 Worker）。当前线上 `https://jnify.plutokeating.beer`，切流目标 `https://jellit.plutokeating.beer`；不使用 Cloudflare Pages 或其他域名。
- **生产监测**：`smoke-production.yml` 每日 01:17 UTC（北京时间 09:17）及手动执行，覆盖官网 SPA 路由、Worker `/health`、Admin 登录/会话/只读端点与 Android API 31 模拟器安装启动。
- **发布**：tag `vX.Y.Z` → Actions 构建 APK/AAB/iOS 归档并发布 GitHub Release（详见 `docs/devops/release.md`）。Android **固定 release keystore 签名**（v0.1.2 起，keystore/口令走 GH Secrets，不入库；保证版本间签名一致、支持覆盖安装更新）。
- **前端**：生产构建无需 `.env`（`AppConfig.load` 用 `isOptional` 回退内置生产 Base URL；账号服务地址与 client 固定在 `Account` 里）；**主 `AndroidManifest.xml` 声明 `INTERNET` 权限**（release 网络必需，Flutter 默认只在 debug/profile manifest 带）。
