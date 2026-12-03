# 路由委托的最终验收（待执行）

以下前置齐备后，在同一隔离 issuer 上用合成账号 A/B 和合成项目做一次联合验收：

- Luwu `e02d309`：按 `docs/PRODUCT_DELEGATION.md` 与 `deploy/gcp/clients.delegation-candidate.json` 独立登记两个专用客户端；每次发起委托都确认精确权限。普通登录和 RISC 删除事件仍只接受原第一方受众。
- SayIt 提供[私有 `POST /v1/action/verify` 合同](../contracts/sayit-action-verify-v1.md)，通过 `SAYIT_ACTION_VERIFY` service binding 仅授权 JellIt 调用。缺 handler 或 binding 时保持停止托付事项触达，不用回执或缓存放行。
- 核对隔离环境登记的精确回调由各产品实际接收并完成换码。按正式 route 的路径分工接线：`/app/auth` 到 Pages，`/v1/*` 与删除事件 `/api/auth/events` 直达 JellIt Worker；不能用 SPA 回退或重定向转发 bearer。见[接收端路由表](../API.md)。本地合并不配置生产登记、binding 或 route。

1. **回归。** A 用原 app/web 登录，按已授 scope 读写普通事项。第一方 `jellit-app` / `jellit-web` 即使异常获授 behavior/handoff scope，也不能读取行为流或读写 handoff；缺 bearer 为 401。投递与反馈继续只接受原生 app 的对应内部业务 scope。第一方登录不索取第二份授权。
2. **同一账号。** 发起端先验证 A 登录，再单独申请委托。A 的会话与 B 的授权不建立连接，不覆盖旧绑定。A 托付一个项目的事项、读回执；A 的第一方事项列表与行为快照可见同一事项 ID；B 读同一来源回执为 404，事件与快照均无该 ID。请求参数不能切换目标 sub。
3. **客户端及方法。** 走完路由表各行；handoff 缺 read 或 write 任一项均为 403。reader 即使带额外 scope，读事项、写 handoff、feedback、delivery 均为 403；事项、投递记录与事件数不变。handoff 令牌不得读行为或事项、写 feedback 或 delivery。未登记的新路径不得继承专用客户端权利。
4. **签发形状。** Luwu 固定的 `oryd/hydra:v26.2.0` 隔离实例按生产 `access_token: jwt`、`scope: exact`、5 分钟有效期完成授权码 + S256 换码后，access token 形状为 `client_id` + `scp`，且未请求 audience 时实际带 `aud: []`；JellIt 的跨仓测试同时读取 Luwu 镜像、Hydra 配置与候选清单。委托路由只接受该形状：缺 `aud` 或空数组可用；非空时每项必须精确等于 `client_id`。handoff `scp` 集合须精确为 `openid offline_access jellit.handoff.read jellit.handoff.write`，reader 须精确为 `jellit.behavior.read`。`azp`、字符串 `scope`、额外/重复 scope、错误或额外受众、只有受众而无专用 `client_id`、普通 app/web client、错 issuer/签名、过期、缺 sub、`nonce`/`at_hash`/`c_hash` 或非 access `token_use` 均拒绝。ID token 不作访问令牌。签名/issuer/过期失败预期 401；签名有效但 aud/client/scope/令牌种类不符预期 403。只记录状态与脱敏结果。真实形状不兼容即暂停。
5. **删除隔离。** 在合成环境给两个专用受众分别签发合法格式的删除事件，期待 400、无墓碑/任务；普通 bearer 同样不能触发清除。第一方事件仍走原验证与持久化路径。A 已有墓碑时委托访问 410，B 不受影响。
6. **发送前核验。** 用持 `jellit.items.write` 的第一方令牌申请 `POST /v1/now/claim`，对已授权且满足窗口条件的托付事项核对真实 SayIt 核验与单次放行。断开连接、撤销授权或核验不可用后申请新窗口，应返回 `delivery:null` 且无本机通知。缺凭据为 401；只读第一方、handoff 或 reader 令牌申请 claim 均应为 403。不能用委托授权替代投递或反馈身份。

本地检查入口（在 `backend/`）：`npm run typecheck`、`npm test -- test/behavior-api.test.ts test/account-delete.test.ts test/auth-scope.test.ts test/auth.test.ts`。这些 HTTP 用例使用与 Hydra 生产者相同的声明形状和合成数据；不能代替隔离 issuer 的双授权、撤销与实际入口连通验证。自包含 access token 在其 5 分钟有效期内不能靠离线 JWKS 验证感知刚发生的撤销；联合验收须验证撤销后 refresh 失败、发起端停止发送，以及旧 token 到期后 401，不能声称即时撤销或完整授权 E2E。

## 生产接收端部署与回滚

- 2026-12-03 修改前的正式 `jellit-api` 部署为 Cloudflare version `4872d3bd-9fb4-41df-876e-b8362d1f4a2d`（上一份代码上传 `f644798f-8b56-453f-bd33-eef160d9ef6b`），`APP_VERSION=0.3.0`，`CAUSALLY_CLIENT_IDS=jellit-app,jellit-web`，删除消费者保持 `0`。两个候选客户端不加入该变量，账号删除 audience 因而不变。
- 本接收约束已从提交 `3dd3a06` 部署为 Cloudflare version `4c0dc499-a346-4aed-b4bc-078658f2fc2e`，100% 流量；绑定、vars 与上述正式配置一致。部署后正式域 `/health` 为 200，行为快照和 handoff 回执无 bearer 均为 401。未使用真实用户令牌，错误 aud/scope 的正式域 403 与授权 E2E 仍未验收。
- 生产安全修复从提交 `1f1bef6`（含前置 `e776abb`）部署为 Cloudflare version `4ada9c14-31ab-4cc0-8922-552116b37bdb`，tag `1f1bef6-delegation-safe`，100% 流量。版本详情确认 `SAYIT_ACTION_VERIFY` 指向 `sayit-api#SayItActionVerify`，原 D1/DO/R2、`PUBLISH_TOKEN`、普通客户端列表、空 cron 和删除消费者关闭状态保持。部署前已确认 SayIt version `655e7535-03f9-476d-ba0d-5b80b788682f` 存在私有 named handler；部署后 `/health` 为 200，匿名 items / behavior / handoff 均为 401，公开发行索引为 200。错误 client/scope/aud 的 403 由真实 RS256 签名与本机 JWKS 的 HTTP 测试证明；未使用真实用户令牌，正式域授权 E2E 未执行。
- 接收约束可在候选客户端登记前先发布：没有 issuer 签发的专用客户端令牌时新分支不可达；现有 app/web 事项 API、公开发行 API、删除事件 audience 与数据绑定不变。发布仍使用 `backend/wrangler.jellit-api.jsonc`，其中 `SAYIT_ACTION_VERIFY` 固定指向 service `sayit-api` 的 named entrypoint `SayItActionVerify`；不执行迁移、不启用 cron、不修改 route 或 Pages。缺 binding、上游非 200、超时或响应字段不完全匹配时，触达前核验失败并返回 `delivery:null`。
- 发布后只做无凭据和无真实用户令牌的冒烟：`/health` 为 200、委托路由无 bearer 为 401。错误 aud/scope 的 403 先由本地签名 HTTP 测试证明；没有隔离 issuer 的真实候选 token 时不得把正式域写成该项已验收。
- 回滚先停止 Luwu 候选登记/入口和所有托付事项触达，确认没有新的委托写入，再用 `wrangler versions deploy 4c0dc499-a346-4aed-b4bc-078658f2fc2e@100% --name jellit-api` 恢复直接前版；随后复验 `/health` 200、匿名 401、公开发行索引和普通 app/web items 主路径。该旧版没有 SayIt service binding 且仍接受部分非生产委托形状，回滚后不得打开 behavior/handoff 外部入口。不要回滚 D1/R2/DO、删除 secrets 或重放迁移，因为本变更不改 schema 与数据。
