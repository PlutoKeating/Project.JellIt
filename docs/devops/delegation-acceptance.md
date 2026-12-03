# 路由委托的最终验收（待执行）

以下前置齐备后，在同一隔离 issuer 上用合成账号 A/B 和合成项目做一次联合验收：

- Luwu `e02d309`：按 `docs/PRODUCT_DELEGATION.md` 与 `deploy/gcp/clients.delegation-candidate.json` 独立登记两个专用客户端；每次发起委托都确认精确权限。普通登录和 RISC 删除事件仍只接受原第一方受众。
- SayIt 提供[私有 `POST /v1/action/verify` 合同](../contracts/sayit-action-verify-v1.md)，通过 `SAYIT_ACTION_VERIFY` service binding 仅授权 JellIt 调用。缺 handler 或 binding 时保持停止托付事项触达，不用回执或缓存放行。
- 核对隔离环境登记的精确回调由各产品实际接收并完成换码。按正式 route 的路径分工接线：`/app/auth` 到 Pages，`/v1/*` 与删除事件 `/api/auth/events` 直达 JellIt Worker；不能用 SPA 回退或重定向转发 bearer。见[接收端路由表](../API.md)。本地合并不配置生产登记、binding 或 route。

1. **回归。** A 用原 app/web 登录，按已授 scope 读写事项。仅有事项 scope 的令牌读行为、读写 handoff 均为 401。第一方持对应业务 scope 时仍能读写各自路由。第一方登录不索取第二份授权。
2. **同一账号。** 发起端先验证 A 登录，再单独申请委托。A 的会话与 B 的授权不建立连接，不覆盖旧绑定。A 托付一个项目的事项、读回执；A 的第一方事项列表与行为快照可见同一事项 ID；B 读同一来源回执为 404，事件与快照均无该 ID。请求参数不能切换目标 sub。
3. **客户端及方法。** 走完路由表各行；read-only handoff 不可写，write-only 不可读。reader 即使带额外 scope，读事项、写 handoff、feedback、delivery 均为 401；事项、投递记录与事件数不变。handoff 令牌不得读行为或事项、写 feedback 或 delivery。未登记的新路径不得继承专用客户端权利。
4. **签发形状。** 检查隔离 issuer 实际签发的 access token：缺 `aud` 且有准确 `client_id` 可用；存在 `aud` 则必须命中该客户端。有 `client_id` 但受众不匹配（含空数组）、只有受众而无专用客户端绑定、错 issuer/签名、过期、缺 sub 或缺 scope 均拒绝。ID token 不作访问令牌。只记录状态与脱敏结果。真实形状不兼容即暂停。
5. **删除隔离。** 在合成环境给两个专用受众分别签发合法格式的删除事件，期待 400、无墓碑/任务；普通 bearer 同样不能触发清除。第一方事件仍走原验证与持久化路径。A 已有墓碑时委托访问 410，B 不受影响。
6. **发送前核验。** 用持 `jellit.items.write` 的第一方令牌申请 `POST /v1/now/claim`，对已授权且满足窗口条件的托付事项核对真实 SayIt 核验与单次放行。断开连接、撤销授权或核验不可用后申请新窗口，应返回 `delivery:null` 且无本机通知。用只读第一方、handoff 或 reader 令牌申请 claim 均应为 401；不能用委托授权替代投递或反馈身份。

本地检查入口（在 `backend/`）：`npm run typecheck`、`npm test -- test/behavior-api.test.ts test/account-delete.test.ts test/auth-scope.test.ts test/auth.test.ts`。这些 HTTP 用例使用本地签名与合成数据；不能代替隔离 issuer 的双授权、撤销与实际入口连通验证。
