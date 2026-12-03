# 触达前只读核验 v1（两端候选；待联合验收）

Worker 与 Flutter 的候选均经 JellIt 的同一 claim。Flutter 只上送事项 ID、列表中的 `updated_at` 和当前设备命中的理由类别，不传原始位置、天气、使用时长。`POST /v1/now/claim` 使用当前用户的 `jellit.items.write`，请求 `{"schema_version":"jellit.window.claim.v1","item_id":"…","updated_at":"…","reason_code":"due_soon"}`。成功返回同一版本和 `delivery:{item_id,title,body}`；未获准返回 `delivery:null`。客户端只展示本次响应；丢响应或系统通知失败可以漏提，不能重放许可。claim 写入窗口去重记录，不代表用户收到、打开或完成。

**SayIt handler：** 对端 `b1f2e34b` 的 `services/worker/src/index.ts` 导出 `SayItActionVerify`。JellIt 通过 `SAYIT_ACTION_VERIFY` service binding 调用 `sayit-api` 的这个具名入口，仅取得 `sayit.action.verify` 能力；无公共路由、无记录读权限、无共享账号 token。binding 鉴别调用产品，不能代替用户在 SayIt 建立的行动连接。只在双方使用同一个 issuer 的环境中配对；无域候选不配置 binding。`sub` 取自 JellIt 已验证的会话。禁止把公开入口、普通登录令牌或客户端自报的 `sub` 用于此接口。

`POST /v1/action/verify`，JSON，无缓存：

```json
{"schema_version":"sayit.action.verify.v1","sub":"<authenticated-sub>","source_item_id":"<delegation-id>","source_revision":3}
```

`200 application/json; Cache-Control: no-store`（revision 是当前值，不盲回显请求）。

```json
{"schema_version":"sayit.action.verify.v1","sub":"<authenticated-sub>","source_item_id":"<delegation-id>","source_revision":3,"authorized":true,"actionable":true}
```

SayIt 按 `sub` 定位自己的 UserHub，实时读取 `action_connection`、`action_outbox`、`items`、`sessions` 与项目归属。`authorized:true` 要求连接 active、用户授权仍有效且当前来源仍在授权项目中；`actionable:true` 要求同一委托、封存完成且抽取未失效、本人行动、未完成/取消/删除、当前 `put`、已确认本修订，`action_version` 与 `seen` 相同。旧回执、过期令牌或尚未消费的来源变化不能作为放行依据。无法证明两项则返回 false；无行 404，身份不符 403，核验不可用 503。不得调用会写 outbox 的 projection/reconcile、刷新 token 或顺便补投。拒绝与错误不带来源正文。

JellIt 只接受版本、主体、委托 ID 和正整数修订全部匹配且两个布尔值均为 true 的当次答复。在单用户 DO 的同一次同步执行里复核本地来源绑定、事项状态、静默、时区与安静时段、晚点冷却、理由及当前窗口占用。原生事项不依赖 SayIt。断联、缺 binding、超时或协议不符时，事项仍可在事项列表管理，但不会在“现在”卡或本机通知中递出旧文案。

**联调门槛：** `GET /api/connections/jellit` 是用户登录态下的回执投影，不能用来核验。JellIt 的 SQLite/路由测试使用替身 binding，仅验证接收端；双方必须再用真实 handler 验证撤销、移出项目、来源改期、删除、重连和跨账号拒绝。已交给操作系统的通知不能追溯撤回。
