# 路由委托的最终验收（待执行）

基线：Luwu `0a4b0ac` 的 `docs/PRODUCT_DELEGATION.md` 与 `deploy/gcp/clients.delegation-candidate.json`；[接收端路由表](../API.md)。只用隔离 issuer、合成账号 A/B、合成项目。先确认客户端请求能直达目标 Worker 的 `/v1` 路由，不通过重定向转发 bearer。阻断项不靠放宽验签或生产登记解决。

1. **回归。** A 用原 app/web 登录，按已授 scope 读写事项。仅有事项 scope 的令牌读行为、读写 handoff 均为 401。第一方持对应业务 scope 时仍能读写各自路由。第一方登录不索取第二份授权。
2. **同一账号。** 发起端先验证 A 登录，再单独申请委托。A 的会话与 B 的授权不建立连接，不覆盖旧绑定。A 托付一个项目的事项、读回执；A 的第一方事项列表与行为快照可见同一事项 ID；B 读同一来源回执为 404，事件与快照均无该 ID。请求参数不能切换目标 sub。
3. **客户端及方法。** 走完路由表各行；read-only handoff 不可写，write-only 不可读。reader 即使带额外 scope，读事项、写 handoff、feedback、delivery 均为 401；事项、投递记录与事件数不变。handoff 令牌不得读行为或事项、写 feedback 或 delivery。未登记的新路径不得继承专用客户端权利。
4. **签发形状。** 检查隔离 issuer 实际签发的 access token：缺 `aud` 且有准确 `client_id` 可用；存在 `aud` 则必须命中该客户端。有 `client_id` 但受众不匹配（含空数组）、只有受众而无专用客户端绑定、错 issuer/签名、过期、缺 sub 或缺 scope 均拒绝。ID token 不作访问令牌。只记录状态与脱敏结果。真实形状不兼容即暂停。
5. **删除隔离。** 在合成环境给两个专用受众分别签发合法格式的删除事件，期待 400、无墓碑/任务；普通 bearer 同样不能触发清除。第一方事件仍走原验证与持久化路径。A 已有墓碑时委托访问 410，B 不受影响。
6. **触达前另验。** 离线 JWT 验签不能证明实时撤销。合入触达分支后，断开连接、撤销授权，核对来源在线核验失败时不会发送提醒；不能用 handoff 或 reader 授权替代投递身份。

本地检查入口（在 `backend/`）：`npm run typecheck`、`npm test -- test/behavior-api.test.ts test/account-delete.test.ts test/auth-scope.test.ts test/auth.test.ts`。这些 HTTP 用例使用本地签名与合成数据；不能代替隔离 issuer 的双授权、撤销与实际入口连通验证。
