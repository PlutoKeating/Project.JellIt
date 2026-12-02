# API 文档

JellIt（旧名 J-nify；工程标识保持 `jnify`）的 API 基于 SPEC §7.2 的 API 草案实现于 Cloudflare Worker 后端。生产 Base URL：**`https://jellit.plutokeating.beer`**（主域名；过渡期 `https://jnify.plutokeating.beer` 仍作为别名可用，切流后移除。与官网同一个域名；本地开发 `http://localhost:8787`，`wrangler dev`）。

业务接口 base path 为 `/v1`。`/health`、`/admin` / `/admin/api/*` 与 CausallyID 的 `/api/auth/events` 不在 `/v1` 下。**业务接口鉴权**：`Authorization: Bearer <CausallyID 访问令牌>`。issuer 由 `CAUSALLY_ISSUER` 运行时配置（生产 `https://id.causally.xyz`），客户端只接受 `CAUSALLY_CLIENT_IDS` 里的 `jellit-app`、`jellit-web`；App 用 OIDC 授权码 + PKCE 登录后取得。`sub` 是 CausallyID 账号编号（UUID）；每用户数据在 `USER_HUB.idFromName(sub)` 的 Durable Object 中，D1 只存 `sub_hash`（sub 的 sha256），不再有 `users` 表。读接口（`GET`）要求 scope `jellit.items.read`，其余（改动）要求 `jellit.items.write`：JellIt App（client `jellit-app`）两项都有，`jellit-web` 只有读。`jellit.behavior.read`、`jellit.handoff.read/write` 已声明，行为流与行动合同实现前不授予。令牌缺失 / 无效 / 过期 / 缺 scope → `401 {"detail":"unauthorized"}`；账号已删除（`deleted_subs` 有墓碑）→ `410 {"detail":"account deleted"}`；生产缺 D1、或 `deleted_subs` 表不可用（未迁移/查询失败）时鉴权请求 `503`，不静默跳过墓碑。Host 只接受 `ALLOWED_HOSTS`（过渡期含 `jellit` 与 `jnify`）；`localhost` / `127.0.0.1` 仅在非生产放行。错误统一 `{"detail":"<msg>"}`。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/v1/items/capture` | 一句话 / 分享 / 语音转写录入 → parked |
| PATCH | `/v1/items/{id}` | 编辑标题/类目/期限/预计耗时；`muted: true`=「别再提」一次生效 |
| DELETE | `/v1/items/{id}` | 彻底删除（硬删，需用户二次确认） |
| GET | `/v1/now` | 返回当前唯一 best window（含 reason/fit/options）或空态 |
| POST | `/v1/items/{id}/decision` | `now / later / drop / rescue`（响应含中文 message） |
| GET | `/v1/items?status=` | 全部事项列表（可选按状态过滤） |
| POST | `/v1/signals` | 端侧信号上报，受 privacy scope 限制（403） |
| GET | `/v1/guardrails` | 安静时段 / 授权 / 兼容字段 `max_nudge_budget`（不作提醒次数硬门） |
| PUT | `/v1/guardrails` | 更新护栏（持久化到 user_preferences） |
| DELETE | `/v1/me/data` | 删除当前用户在 JellIt 的全部数据：每用户 DO 全部表（含 `meta` 资料、记忆、事件、`behavior_cursors`）、R2 附件/导出对象、D1 `object_index` 行。删除开始先写 D1 `account_deletion_barriers`，期间 `POST /v1/attachments` 返回 409；清理循环直到对象键集稳定，成功才解除屏障。返回 `{ deleted_commitments, deleted_signals, deleted_object_keys, deleted_object_index_rows, message }`；R2/D1 运营失败返回 503 且带 `failure_stage: object_storage | d1` 与准确的部分状态；DO 侧清理本身失败时 `failure_stage: domain_store`，此时附件尚未开始清理。**不删账号**：CausallyID 账号在账号设置里管理；账号级删除由 `/api/auth/events` 接收 RISC 事件 |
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
| POST | `/admin/api/config/backfill` | 一次性把 jnify-data `system_config` 的 `llm`/`alerts`/`agent_docs` 导入 D1 `admin_config`；body `{ dry_run?: true, keys?: [] }`，重复执行幂等。`JNIFY_DATA_*` 未配置 → 503 |
| POST | `/admin/api/alerts/test` | 测试告警（GitHub Issues + SMTP 双通道） |
| GET | `/admin/api/metrics/closure?days=N` | **Legacy（Task 6 删除）**：仍读 jnify-data `v_closure_rate`；`JNIFY_DATA_*` 未配置 → 503 |
| GET/POST/PUT/DELETE | `/admin/api/docs` | Jennifer 官方文档集 CRUD（identity/workflow/tools + 自定义/skill；保存即热重载） |
| PUT | `/admin/api/docs/reorder` | 文档排序 `{ ids }` |
| GET | `/admin/api/memories?user_id=` | 按用户查看结构化记忆 |
| DELETE | `/admin/api/memories/:id` | 删除单条记忆（不提供编辑） |
| POST | `/admin/api/playground` | LLM playground：`{ message, context?, new_session?, history? }` → `{ systemPrompt, promptTokens, latencyMs, reply, toolResults, degraded }` |
| GET | `/admin/api/costs?days=N` | **Legacy（Task 6 删除）**：仍读 jnify-data `agent_call_logs`；`JNIFY_DATA_*` 未配置 → 503 |
| GET | `/admin` | 管理面板 SPA |

> 频控口径（Q1 定案）：**无硬编码提醒次数上限**；仅保留安静时段（按用户时区）与窗口级 nudge 去重；频率管理由 Jennifer agent 通过节奏策略（`rhythm_policies`）动态决定。

## 示例（生产 URL）

### 录入

```sh
curl -X POST https://jellit.plutokeating.beer/v1/items/capture \
  -H "Authorization: Bearer <JWT>" -H 'Content-Type: application/json' \
  -d '{"raw_text":"月底还信用卡账单","category":"bill","due_at":"2026-09-25T00:00:00"}'
```

### 获取当前最佳窗口

```sh
curl https://jellit.plutokeating.beer/v1/now -H "Authorization: Bearer <JWT>"
```

### 决策（三选项 + 兜底）

```sh
curl -X POST https://jellit.plutokeating.beer/v1/items/<id>/decision \
  -H "Authorization: Bearer <JWT>" -H 'Content-Type: application/json' \
  -d '{"decision":"later"}'
```

> 说明：决策文案由后端返回（`message`），前端 Toast 直接展示；`decision` 取值统一 `now/later/drop/rescue`（`do` 为旧文档笔误，已废弃）。
> 鉴权：示例里的 `<JWT>` 是 CausallyID 账号的访问令牌；Worker 用 jose 按 `CAUSALLY_ISSUER` 的发现文档 + JWKS 验签并检查 scope。数据在 jnify-data 数据服务里，只有 Worker 持有它的服务密钥（`JNIFY_DATA_KEY`）—— **客户端不需要也拿不到这把密钥**。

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
