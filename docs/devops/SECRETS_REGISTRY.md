# DevOps 密钥台账（SECRETS REGISTRY）

> 规则（用户定案 2026-08-27）：**prod 密钥一律以 secret 机制存储**（GitHub Actions Secrets / Cloudflare Worker Secrets / 服务器上的 `data/.env`），**本仓库为 public，任何密钥明文一律不得入库**；本文件只登记「名称 / 用途 / 存放位置 / 维护方式」，不含任何真实值。
> 权威副本：GitHub Secrets（可通过本机 `gh secret list` / 任意设备 GitHub Web 复核）与对应平台控制台；人类记忆副本建议另存于密码管理器。

| 密钥/配置 | 用途 | 存放位置 | 维护方式 |
| --- | --- | --- | --- |
| `SMTP_HOST` = smtp.yeah.net | Worker 告警邮件 | GitHub Actions Secrets（已存）+ CF Worker Secrets `SMTP_HOST`（已同步 2026-08-29）| 旧实例单独审批轮换 |
| `SMTP_PORT` = 465 (SSL) | 同上 | GitHub Actions Secrets（已存）+ CF Worker Secrets `SMTP_PORT`（已同步 2026-08-29）| 同上 |
| `SMTP_USER` = j_nify@yeah.net | 告警发件邮箱 | GitHub Actions Secrets（已存）+ CF Worker Secrets `SMTP_USER`（已同步 2026-08-29）| 同上 |
| `SMTP_AUTH_PROD` | yeah.net 客户端授权码（SMTP 密码，非登录密码） | GitHub Actions Secrets（已存）；CF Worker Secrets `SMTP_AUTH`（已同步 2026-08-29）| `gh secret set SMTP_AUTH_PROD`；切勿发公开渠道 |
| `SESSION_SECRET` | admin 面板登录会话签名（随机 64 位 hex，2026-08-29 生成） | GitHub Actions Secrets（已存）+ CF Worker Secrets（已同步 2026-08-29）| `gh secret set SESSION_SECRET`；轮换=重新生成后重新同步 |
| `OPENWEATHER_API_KEY` | App 本地天气查询（免费可商用，需署名 "Weather by OpenWeather"；2026-08-29 用户提供 prod key） | GitHub Actions Secrets（已存）；release 构建经 `--dart-define` 注入，本地开发走 gitignored `.env` | `gh secret set OPENWEATHER_API_KEY` |
| `ADMIN_USERNAME` / `ADMIN_PASSWORD` | admin 面板登录账号口令；生产只读冒烟使用 | GitHub Actions Secrets（管理员 2026-08-30 更新）+ CF Worker Secrets（同日已同步） | 单独审批目标 Worker 的轮换，同时更新冒烟凭据，再验证登录 |
| `GH_PAT` | 告警自动建 GitHub Issue（fine-grained，仅 Issues read/write） | GitHub Actions Secrets（已存）+ CF Worker Secrets（已同步） | 创建/轮换指引见 `docs/DECISION_REGISTER.md` §5.2 |
| `TIANDITU_KEY` | 天地图逆地理编码（**浏览器端**类型 key，域名白名单 `jellit.plutokeating.beer`（Worker 代理调用时带的 Referer，见 `src/routes/geo.ts`）；App 经 `/v1/geo/reverse` 代理调用，不打包进 APK；代理请求携带 Referer 过白名单，见 DECISION_REGISTER §5.1） | 已配置（2026-08-29，用户提供）→ CF Worker Secrets | 天地图控制台申请「浏览器端」key → 白名单配本站域名 |
| `CLOUDFLARE_ACCOUNT_ID` | Wrangler 定位 Cloudflare 账户 | GitHub Actions Secrets（已存） | 部署/运维工作流使用；更换账户时更新 |
| `CLOUDFLARE_API_TOKEN` | 旧 Worker 部署与 secrets | GitHub Actions Secrets（历史） | 切换前撤销旧部署权限；新 Builds 使用独立最小权限 |
| `JNIFY_DATA_URL`（**LEGACY，退役后删**） | 仅用于退役前一次性配置回填：Worker 读旧 jnify-data 的地址（生产 `https://data.jnify.plutokeating.beer`） | CF Worker Secrets；请求路径不使用；回填时本地 `backend/.dev.vars` 可临时指向 `http://127.0.0.1:8789` | `wrangler secret put JNIFY_DATA_URL`；回填并核对 `admin_config` 后删除 |
| `JNIFY_DATA_KEY`（**LEGACY，退役后删**） | 旧 jnify-data 的服务密钥，只服务配置回填；请求路径不使用 | 服务器上 `data/.env`（权限 600）+ CF Worker Secrets，两边必须相同 | 回填完成后删除 Worker secret；轮换只影响回填窗口 |
| `CAUSALLY_ISSUER`（可选） | Worker 验签用的账号服务地址（CausallyID，OIDC issuer） | 非敏感；缺省 `https://id.causally.xyz` | 只在换账号服务时设置 |
| `LLM_API_BASE/LLM_API_KEY/LLM_MODEL` | 旧版兼容环境变量，非 Jennifer 主配置通道 | CF 变量/密钥（可留空） | 当前 provider/key/model 由 Admin 写入 D1 `admin_config.llm` 并热加载（退役前可用 `/admin/api/config/backfill` 导入旧 `system_config`）；不应在文档或仓库写真值 |
| Android 签名 keystore 及口令 | 前端 release APK/AAB 签名（v0.1.2 起固定签名，支持覆盖更新） | GitHub Actions Secrets：`ANDROID_KEYSTORE_BASE64` / `ANDROID_KEYSTORE_PASSWORD` / `ANDROID_KEY_ALIAS` / `ANDROID_KEY_PASSWORD`（已存）+ 本机 `~/.android/jnify-release.jks`（**不入库，务必备份**） | `gh secret set` |
| `JELLIT_PUBLISH_ORIGIN` | 官方 Android 发行窄写 API 的固定 HTTPS origin（非 secret，不含路径） | GitHub environment `jellit-official-release` variable，2026-12-03 已配置为正式 `jellit-api` origin | 只允许 HTTPS origin，不含路径；新 tag 自动双发布尚待真实 run 验收 |
| `JELLIT_PUBLISH_TOKEN` / Worker `PUBLISH_TOKEN` | tag 流程把已验签批次写入正式发行 R2；不能撤回 | GitHub environment secret + 目标 Worker secret，2026-12-03 已安全轮转同步；受保护 `/state` 用新值读回 generation 2 | 同一随机值分别写两端；不授予 Cloudflare/R2 控制面权限，不回显值 |
| Worker `WITHDRAW_TOKEN` | 维护者撤回发行槽；不能发布，不给 Actions | 仅目标 Worker secret；2026-12-03 secret 名单确认尚未配置 | 与 `PUBLISH_TOKEN` 独立生成；相同值会让发行 writer 拒绝全部请求；配置前不得声称紧急撤回可用 |
| App Link 校验指纹（SHA-256） | 原用于邮件确认/重置回调唤起 App；2026-10-07 起 App 不再声明 App Link，文件仍在 `website/public/.well-known/assetlinks.json` | **公开值，非密钥** → 直接入仓库该 JSON（无需 secret）；值=`9d9018a5…369d6b3`（release 证书，轮换签名才需更新） | 证书轮换时更新 JSON |
| 本地开发配置 | 本地 `wrangler dev` 用本机模拟的 D1 / R2 / DO；旧数据服务只在回填窗口临时启动 | `backend/.dev.vars`（gitignored，模板 `.dev.vars.example`） | 本机维护 |

> **发布切换**：上表记录旧实例的配置历史。向旧 Worker 批量同步 secrets 的 Action 已退役；撤销其部署 token，不删除运行时 secrets。新候选用独立最小权限，按需单独审批，不复制旧 secrets。

### 轮换顺序与验证

1. 在源系统生成/更新值，立即更新对应 GitHub Actions Secret。
2. 单独审批目标 Worker 的轮换操作；不要用历史 GH 值覆盖已更新的 Worker secret。
3. 运行 `Production Smoke`；Admin 凭据是强制项（`SMOKE_REQUIRE_ADMIN=1`），错配会显式失败。
4. 只用 `gh secret list` / `wrangler secret list` 核对“名称与更新时间”，不在终端、Issue、Actions 日志或文档中回显真值。

## 轮换与泄露处置
- **已停用（2026-10-07）**：`SUPABASE_URL`、`SUPABASE_ANON_KEY`、`SUPABASE_SERVICE_KEY`、`DATABASE_URL`/`DIRECT_DATABASE_URL`。代码与工作流已不再读取；GitHub Actions Secrets、CF Worker Secrets 里若还留着可以删除，Supabase 项目停用后对应密钥一并作废。
- **当前待办（2026-08-30）**：`TIANDITU_KEY` 曾误写入公开仓库文档。`main`、`v0.2.0`、`v0.3.0` 的可达历史已重写，168 个可达提交验证无剩余匹配；但旧 clone/fork/平台缓存可能保留已曝光值。必须在天地图控制台轮换，然后更新 GH Secret、同步 Worker 并运行生产冒烟；未轮换前不得标记为已处置。
- 任一密钥疑似泄露：立即在对应平台轮换（网易授权码→设置页重新生成；CF→控制台重新生成；`JNIFY_DATA_KEY`→见上表），随后 `gh secret set` 覆盖，并更新本台账。
- SMTP 现在只用于 Worker 告警邮件，见 `docs/devops/smtp.md`。登录相关邮件（验证码）由 CausallyID 账号服务发送，不经本项目的 SMTP。
