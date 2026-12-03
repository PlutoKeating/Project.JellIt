# API 文档

**Web 授权口径修订：** 下文“`jellit-web` 只有读”描述的是只读授权情形。登记允许申请事项读写，实际权限以本次令牌及 Worker 鉴权为准。普通登录和只读登录均使用 `/app/auth`；见 [Web 应用与最终验收](devops/canonical-web-app.md)。

JellIt（旧名 J-nify；工程标识保持 `jnify`）的 API 基于 SPEC §7.2 的 API 草案实现于 Cloudflare Worker 后端。当前线上 Base URL：**`https://jnify.plutokeating.beer`**；切流目标是 `https://jellit.plutokeating.beer`，DNS/Worker Route 就绪后切换（见 `docs/devops/cutover.md`）。与官网同一个域名；本地开发 `http://localhost:8787`，`wrangler dev`。

业务接口 base path 为 `/v1`。`/health`、`/admin` / `/admin/api/*` 与 CausallyID 的 `/api/auth/events` 不在 `/v1` 下。业务请求带 `Authorization: Bearer <CausallyID 访问令牌>`。普通登录与 RISC 删除事件的 `CAUSALLY_CLIENT_IDS` 保持 `jellit-app,jellit-web`。第一方按本次授权的 scope 访问对应接口；事项读写分别要求 `jellit.items.read`、`jellit.items.write`。行为和行动 scope 不继承事项权限。

**路由委托（本地候选，未登记）**：以下方法和路径额外接受一个专用客户端。不扩大全局白名单，不下发存储权限。

| 专用 `client_id` | 方法与路径 | 必需 scope |
| --- | --- | --- |
| `sayit-jellit-handoff` | `POST /v1/handoffs`、`/v1/handoffs/cancel`、`/v1/handoffs/delete` | `jellit.handoff.write` |
| `sayit-jellit-handoff` | `GET /v1/handoffs/{source_product}/{source_item_id}` | `jellit.handoff.read` |
| `gleanit-jellit-reader` | `GET /v1/behavior/snapshot`、`/v1/behavior/events` | `jellit.behavior.read` |

Worker 从配置的 `CAUSALLY_ISSUER` 取得 discovery 与 JWKS，按当前 Hydra JWT 访问令牌形状核验 RS256、`iss`、`exp`、`sub`、`client_id` 与数组 `scp`；委托令牌拒绝 `azp`、字符串 `scope` 及 ID-token 特征。`sayit-jellit-handoff` 的令牌 scope 集合必须精确等于 `openid offline_access jellit.handoff.read jellit.handoff.write`；`gleanit-jellit-reader` 必须精确等于 `jellit.behavior.read`。`aud` 可省略或为空数组；非空时每一项都必须精确等于签发客户端，不能用错误/额外受众与客户端互相兜底。普通 `jellit-app` / `jellit-web` 即使异常拿到同名 scope 也不能使用委托路由；两个专用客户端均不能读取普通事项、写投递或反馈。账号只取已验证的 `sub`，用 `USER_HUB.idFromName(sub)` 寻址，不能由请求参数切换 owner。项目选择仍由 SayIt 按同一 `sub` 保管，并在触达前经私有核验合同重新确认；JellIt 不把 bearer 自行解释为项目清单。完整隔离验收见[委托用例](devops/delegation-acceptance.md)。

缺 bearer、签名/issuer/有效期无效返回 `401`；签名有效但客户端、`aud` 或 scope 不符合上述接收合同返回 `403`；账号墓碑仍返回 `410`。自包含访问令牌在过期前不能只靠本地 JWKS 校验感知 issuer 端刚发生的撤销；当前 Hydra 访问令牌有效期为 5 分钟，发起端撤销后必须停止刷新与发送，触达前另做在线授权核验。不能把本地路由测试记为撤销 E2E。

`GET /v1/behavior/deletion/{sub_hash}` 仍是公开的只读删除 capability。凭据缺失、无效或缺 scope → `401`；已删除账号 → `410`；生产缺 D1 或墓碑查询失败 → `503`。D1 通常只存 `sub_hash`；`pending_deletions` 为定位 DO 暂存原始 `sub`，消费者处理后删除整行。Host 只接受 `ALLOWED_HOSTS`，开发环境另允许 `localhost` / `127.0.0.1`；错误统一 `{"detail":"<msg>"}`。

行为流与行动合同的公开字段冻结在 `docs/contracts/jellit.behavior.v1.json` 与 `docs/contracts/jellit.action.v1.json`；生产者与消费者用同一份夹具测试。行为事件默认不含标题、正文、聊天文本、评论或 Jennifer 私有记忆，`item.updated` 只带字段名与安全状态，墓碑只含 ID/类型/时间。删除 capability 回执存 D1 `deletion_receipts`，在账号/数据清理前写入，`deleted_subs` 与 DO/R2 清除后仍保留；`sub_hash` 本身就是凭证，接口不需要也不会接受已失效的访问令牌。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/v1/items/capture` | 一句话 / 分享 / 语音转写录入 → parked |
| PATCH | `/v1/items/{id}` | 编辑标题/类目/期限/预计耗时；`muted: true`=「别再提」一次生效 |
| DELETE | `/v1/items/{id}` | 彻底删除（硬删，需用户二次确认） |
| GET | `/v1/now` | 返回当前唯一 best window（含 reason/fit/options）或空态 |
| POST | `/v1/items/{id}/decision` | `now / later / drop / rescue`（响应含中文 message） |
| GET | `/v1/items?status=` | 全部事项列表（可选按状态过滤） |
| POST | `/v1/attachments` | 上传附件（原始字节，`content-type` 落 R2 metadata；≤10 MiB）。对象键 `u/<sha256(sub)>/attachments/<contentId>`，返回 `{ id, kind, bytes, sha256, created_at }`；键由服务端从 `sub_hash` 与 content id 派生；删除屏障期间 409 |
| GET | `/v1/attachments/{id}` | 读取本账号附件；跨 sub / 已删除 404。响应为原始字节，不内联进 JSON |
| POST | `/v1/me/export` | 账号导出：返回 manifest、DO 转储引用与 R2 存活对象清单；不内联正文或 HTML |
| GET | `/v1/behavior/snapshot` | 行为流对账快照：只返回当前事项的 `item_id/status/revision/updated_at/due_at/muted/source`，不含标题/正文；`generation` 为快照时的 `head_cursor`，读取无副作用。scope `jellit.behavior.read` |
| GET | `/v1/behavior/events?after=&limit=` | append-only 行为事件，按 `cursor` 升序。缺 `after` 或非法 → 400；`after` 超过 `head_cursor` → 409；早于 `oldest_cursor` 保留窗口 → 410（先做 `after=0` 全量对账）。`limit` 默认 100、上限 500。返回 `{ schema_version, after, limit, head_cursor, oldest_cursor, next_after, has_more, events }`；读取不推进服务端游标，消费方本地持久化后才用自己的 `after` 再拉。墓碑事件只含 `event_id/cursor/aggregate_*/kind/revision/occurred_at/recorded_at/schema_version/tombstone`。scope `jellit.behavior.read` |
| POST | `/v1/behavior/delivery` | 权威投递回执：`{ event_id, nudge_id, status: delivered/failed/opened, channel?, receipt_id?, occurred_at? }`。`event_id` 必填，重放返回同一 cursor/revision，不增加证据；返回含 `authority: "delivery_receipt"` 与 `completion: false`，**不代表完成**，不写决定、不把事项标为 done。scope `jellit.behavior.write`（只读消费者不能投递） |
| POST | `/v1/feedback` | 行为反馈：`{ event_id?, feedback_id?, decision_id?, feedback_type?, rating?, comment? }`。同一 `event_id` 幂等，同一 `event_id` 不带 `feedback_id` 时服务端用确定性聚合 ID 重放。`comment` 只落 JellIt 领域表，不进入 `behavior_events`。scope `jellit.feedback.write`（只读消费者不能反馈） |
| GET | `/v1/behavior/deletion/{sub_hash}` | **删除 capability，公开只读**：`:receipt` 是 CausallyID `sub` 的 sha256（消费者从连接取得）。只查 D1 `deletion_receipts`，不要求访问令牌、不经过 DO；返回 `{ deleted: true, deleted_at, kind, version, state }`，`deleted_at` 是 epoch 毫秒，`kind ∈ account_purged/user_data_delete`；`state=scheduled` 表示回执已写、清理未确认，`complete` 表示清理成功，失败保持 `scheduled`。不含账号名、标题或事项内容；未知/格式不合法 404；按来源 IP 限流。账号已 410 或 DO 已清空后仍保留 |
| POST | `/v1/handoffs` | SayIt 托付：`{ schema_version: "jellit.action.v1", idempotency_key, source_product, source_item_id, source_revision, derived: { title, due_at?, category? } }`。首次接受为 `parked`；同一幂等键重试返回同一事项与回执，不建重复事项；来源新修订更新未被用户改过的 `title/due_at/category`，`done/abandoned/muted` 不复活。来源只提供稳定 `(source_product, source_item_id)`，不接收 issuer 映射。scope `jellit.handoff.write` |
| GET | `/v1/handoffs/{source_product}/{source_item_id}` | 回执投影：`{ schema_version, source_product, source_item_id, source_revision, item_id, state, revision, updated_at, tombstone }`，不含标题；事项删除后仍按稳定来源 ID 返回 `state: "deleted", tombstone: true`。scope `jellit.handoff.read` |
| POST | `/v1/handoffs/cancel` | 来源取消：`{ schema_version?, idempotency_key, source_product, source_item_id, source_revision? }`。停止未来窗口与已计划提醒；同一幂等键重放不重复写事件。终态不再改写 → 409，来源不存在 → 404。scope `jellit.handoff.write` |
| POST | `/v1/handoffs/delete` | 来源隐私删除：同 cancel 请求体。清除派生事项正文（`items` 行）、决定理由/反馈评论与 live 来源绑定，保留只含稳定来源 ID/时间的回执墓碑；重复同键不重复写事件。账号级清理仍由 Task 8 删除消费者负责。scope `jellit.handoff.write` |
| POST | `/v1/now/claim` | Flutter 本机通知发出前申请当次窗口；与 `GET /v1/now` 共用来源核验和去重。`jellit.items.write`。[请求、响应与对端条件](contracts/sayit-action-verify-v1.md) |
| POST | `/v1/signals` | 端侧信号上报，受 privacy scope 限制（403） |
| GET | `/v1/guardrails` | 安静时段 / 授权 / 兼容字段 `max_nudge_budget`（不作提醒次数硬门） |
| PUT | `/v1/guardrails` | 更新护栏（持久化到 user_preferences） |
| DELETE | `/v1/me/data` | 删除当前用户在 JellIt 的全部数据：每用户 DO 全部表（含 `meta` 资料、记忆、事件、`behavior_cursors`）、R2 附件/导出对象、D1 `object_index` 行。删除开始先写 D1 `account_deletion_barriers` 与 `deletion_receipts`（`kind=user_data_delete, state=scheduled`，在 DO/R2 清理前提交），期间 `POST /v1/attachments` 返回 409；清理成功后把回执推进到 `state=complete`，失败保持 `scheduled`；清理循环直到对象键集稳定，成功才解除屏障。返回 `{ deleted_commitments, deleted_signals, deleted_object_keys, deleted_object_index_rows, message }`；R2/D1 运营失败返回 503 且带 `failure_stage: object_storage | d1` 与准确的部分状态；DO 侧清理本身失败时 `failure_stage: domain_store`，此时附件尚未开始清理。**不删账号**：CausallyID 账号在账号设置里管理；账号级删除由 `/api/auth/events` 接收 RISC 事件 |
| POST | `/v1/llm/draft` | 旧版兼容草稿端点（模板降级）；Jennifer 对话内的草稿使用 `/v1/jennifer/chat` 工具链 |
| GET | `/v1/me/profile` | 当前用户资料（`{ account_id, nickname }`；`account_id` 是 sub 的 sha256，不返回原始 sub；昵称来自每用户 DO 的 `meta`，可空） |
| PUT | `/v1/me/profile` | 更新昵称（用户名，**非唯一**）：`{ nickname }`，空/超 64 字符 → 400 |
| PUT | `/v1/me/timezone` | 更新用户时区（IANA，如 `Asia/Shanghai`）；静默时段按该时区计算 |
| POST | `/v1/jennifer/chat` | 与 Jennifer 对话：`{ message, history?, context?, session_id?, new_session?, stream? }` → 自然语言事项 CRUD / 节奏策略 / 记忆 / 草稿；`stream: true` 时返回 SSE 事件流；默认返回 `{ reply, toolResults, degraded }` |
| POST | `/v1/jennifer/undo` | 一键撤销 agent 数据改动：`{ action_id }`（活跃会话内卡片入口，服务端 24h 保留期） |
| GET | `/v1/rhythm` | 返回当前用户全部类目的提醒节奏策略（本地执行引擎消费 agent 写入的策略） |
| POST | `/v1/metrics/events` | 匿名指标事件：`event_type ∈ capture/nudge_sent/nudge_opened/decision/rescue_action/complaint`（不含事项内容）。可选 `event_id` 只接受 UUID 或十六进制 hash（32/40/64 位）；唯一性按 `(sub_hash, event_id)`，同一账号重试不重复计数 |
| POST | `/v1/geo/reverse` | 天地图逆地理编码代理（服务端 `TIANDITU_KEY`，坐标二次模糊化，仅返回城市/地址文本） |
| POST | `/api/auth/events` | CausallyID RISC 账号删除推送：body 是 `secevent+jwt`（ES256、`account-purged`、带 `jti`）。校验失败 `400`、事件体超过 64 KiB `413`、D1 未绑定或写入失败 `503 {"detail":"deletion_not_ready"}`。`deleted_subs` 与 `pending_deletions` 同一 D1 batch 提交后，只有 `DELETION_CONSUMER_READY=1` 才回 `202 {"state":"pending"}`；消费者未就绪（生产默认 `0`）时任务已持久化但仍回 503，平台会继续重试，绝不谎报已清理。同一 `sub`/`jti` 重放幂等；消费者删除 pending 行后重放会安全重建，`deleted_subs` 继续阻断访问 |
| GET | `/health` | 健康检查 |
| GET | `/` | Worker 元信息（name/version/env） |

### Admin 面板（浏览器 `/admin`，管理员登录）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/admin/api/login` | 登录（CF 环境变量 `ADMIN_USERNAME`/`ADMIN_PASSWORD`/`SESSION_SECRET`，签名 session cookie） |
| POST | `/admin/api/logout` | 清除 Admin session cookie |
| GET | `/admin/api/session` | 会话状态 |
| GET/PUT | `/admin/api/config/llm` | LLM 多 provider 配置（baseUrl/多 key/多模型/模型级尝试顺序 `providerId/modelId`/超时），保存即热加载 |
| GET | `/admin/api/models/providers` | models.dev 供应商列表（公开 API；每项含 id/name/baseUrl（由 api 字段推导，无法推导为 null）/models） |
| GET | `/admin/api/models/provider/{id}` | 某供应商及其模型列表 |
| GET/PUT | `/admin/api/config/alerts` | 告警阈值（投诉率/降级率/收件邮箱） |
| POST | `/admin/api/config/backfill` | **LEGACY（唯一例外，退役后删除）**：一次性把旧 jnify-data `system_config` 的 `llm`/`alerts`/`agent_docs` 导入 D1 `admin_config`；body `{ dry_run?: true, keys?: [] }`，重复执行幂等。`JNIFY_DATA_*` 未配置 → 503。必须先回填、核对 `admin_config`，再关停旧服务 |
| POST | `/admin/api/alerts/test` | 测试告警（GitHub Issues + SMTP 双通道） |
| GET/POST/PUT/DELETE | `/admin/api/docs` | Jennifer 官方文档集 CRUD（identity/workflow/tools + 自定义/skill；保存即热重载） |
| PUT | `/admin/api/docs/reorder` | 文档排序 `{ ids }` |
| GET | `/admin/api/meta` | D1 账号/设备/到期窗口/对象索引/用量计数与 `pending_deletions` 积压；返回 503 表示迁移未就绪 |
| POST | `/admin/api/deletions/consume` | 消费 `pending_deletions`：barrier → DO/D1/R2 清理 → 回执 complete → 删除 pending。cron 每 15 分钟自动运行，也可手动触发 |
| POST | `/admin/api/accounts/{userId}/dump` | 管理员导出该 `sub` 的 DO 全部领域表（含 `meta` handoff 绑定/墓碑）；完整用户数据，按敏感文件保管 |
| POST | `/admin/api/accounts/{userId}/restore` | 管理员恢复 DO 转储；D1 `deleted_subs`/`deletion_receipts` 有记录时 410，D1 未绑定 503 |
| POST | `/admin/api/accounts/{userId}/objects/restore` | 单对象恢复：`{ key, content_base64, content_type }`；只写 live index、哈希匹配、无删除墓碑/barrier 的对象，返回 `{ restored, key }` |
| GET | `/admin/api/memories?user_id=` | 按用户查看结构化记忆 |
| DELETE | `/admin/api/memories/:id` | 删除单条记忆（不提供编辑） |
| POST | `/admin/api/playground` | LLM playground：`{ message, context?, new_session?, history? }` → `{ systemPrompt, promptTokens, latencyMs, reply, toolResults, degraded }` |
| GET | `/admin` | 管理面板 SPA |

> 频控口径（Q1 定案）：**无硬编码提醒次数上限**；仅保留安静时段（按用户时区）与窗口级 nudge 去重；频率管理由 Jennifer agent 通过节奏策略（`rhythm_policies`）动态决定。

## 示例（生产 URL）

### 录入

```sh
curl -X POST https://jnify.plutokeating.beer/v1/items/capture \
  -H "Authorization: Bearer <JWT>" -H 'Content-Type: application/json' \
  -d '{"raw_text":"月底还信用卡账单","category":"bill","due_at":"2026-09-25T00:00:00"}'
```

### 获取当前最佳窗口

```sh
curl https://jnify.plutokeating.beer/v1/now -H "Authorization: Bearer <JWT>"
```

### 决策（三选项 + 兜底）

```sh
curl -X POST https://jnify.plutokeating.beer/v1/items/<id>/decision \
  -H "Authorization: Bearer <JWT>" -H 'Content-Type: application/json' \
  -d '{"decision":"later"}'
```

> 说明：决策文案由后端返回（`message`），前端 Toast 直接展示；`decision` 取值统一 `now/later/drop/rescue`（`do` 为旧文档笔误，已废弃）。
> 鉴权：示例里的 `<JWT>` 是 CausallyID 账号的访问令牌；Worker 用 jose 按 `CAUSALLY_ISSUER` 的发现文档 + JWKS 验签并检查 scope。数据在每用户 Durable Object + D1 + R2 里，只有 Worker 持有这些绑定 —— **客户端不需要也拿不到任何存储凭据**。

### 与 Jennifer 对话（v0.3.0 完整版）

`POST /v1/jennifer/chat` 请求体：

```json
{
  "message": "现在适合处理晒被子吗？",
  "history": [{ "role": "user", "content": "..." }],
  "context": { "calendar_free_slots": [], "weather": {}, "usage": {}, "active_window": {} },
  "session_id": "uuid",
  "new_session": true,
  "stream": true
}
```

- `history`：≤12 条，服务端仅接受 `user/assistant` 角色（阻断 system/tool 注入）；
- `context`：设备本地数据**完整原文**拼入本轮 prompt（日历空闲/天气/usage/窗口摘要），**不落库、不记日志**，上限 4KB；
- `session_id` + `new_session=true`：新会话开始时把「用户记忆文档」随官方文档集注入 system prompt 一次；
- `stream: true`：SSE 事件序列 `start → tool(进度) → delta(文本增量) → done(reply+toolResults+degraded) / error`；`done` 的 `toolResults` 每项含 `tool/ok/result`，数据改动项带 `result.action_id` 供前端渲染撤销卡片。

`POST /v1/jennifer/undo`：`{ action_id }` → `{ ok, tool }`；支持逆操作：items_create→删、items_update→还原、items_delete→快照重建、rhythm_set→还原、guardrails_set→还原、memory_write/delete→还原、steps_set→还原。
