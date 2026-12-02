# JellIt Frontend（旧名 J-nify）

Flutter（Dart）客户端，**无 Docker**。登录用 PlutoKeating 账号（flutter_appauth，OIDC 授权码 + PKCE）；业务 REST 调 Cloudflare Worker 后端（生产 `https://jnify.plutokeating.beer`，代码内置默认；`.env` 可覆盖）。

结构：

```
frontend/
├── lib/
│   ├── main.dart              # 入口：AppConfig.load + Account.load（读出已保存的登录状态）+ AuthGate
│   ├── auth/                  # Account（PlutoKeating 账号登录、令牌存取与静默刷新）+ AuthGate（登录态路由）
│   ├── core/config/           # AppConfig（dotenv + 生产默认值）
│   ├── core/api/              # ApiClient（Bearer 访问令牌注入、401 清掉本机登录状态）
│   ├── services/              # API/SSE、会话 SQLite、离线队列、信号/本地窗口与通知
│   ├── models/                # ItemCommitment（含 options）
│   ├── screens/               # 现在/全部/我的/设置/Jennifer 对话/登录
│   └── widgets/               # 焦点卡/录入/任务行/对话卡片
├── test/                       # 16 项单元/widget 测试
├── integration_test/           # Android 安装启动冒烟
├── android/ ios/ web/         # 平台目录（minSdk 31 / iOS target 15.0；Android 用 manifestPlaceholders 的 appAuthRedirectScheme 接登录回调）
├── pubspec.yaml               # 唯一版本来源（version:；`+N`=versionCode 必须单调递增）
└── .env.example               # BACKEND_BASE_URL / APP_ENV / API_TIMEOUT / OPENWEATHER_API_KEY
```

相关文档：[ARCHITECTURE.md](ARCHITECTURE.md)、[QUICK_START.md](QUICK_START.md)；发布流程见 `docs/devops/release.md`。

## 发布/打包要点（v0.1.2 起）

- **主 `AndroidManifest.xml` 声明 `INTERNET` 权限**：Flutter 默认只在 debug/profile manifest 带该权限，release 只合入 main 清单；缺失 → release 包无网络（注册/登录报 `Failed host lookup`）。
- **固定 release 签名**：`build.gradle.kts` 从环境变量读 keystore（`ANDROID_KEYSTORE_PATH/PASSWORD/ALIAS/KEY_PASSWORD`，CI 经 GH Secrets 注入；未配置回退 debug）。签名固定才支持 APK 覆盖安装更新。
- `.env` 为可选（`isOptional:true`）：release 无 `.env` 资产时回退 dart-define/内置生产默认值。
- **登录回调（2026-10-07 起）**：`build.gradle.kts` 设 `manifestPlaceholders["appAuthRedirectScheme"] = "com.plutokeating.jnify"`，回调 `com.plutokeating.jnify://callback`。原先给 Supabase 邮件回调用的 App Link intent-filter 已删除。
- ⚠️ **versionCode 规则（v0.1.5 起）**：`pubspec.yaml` 的 `+N`=Android versionCode，**须随发版严格递增且 > 历史最大值**（当前最大=6，v0.3.0=`+6`）。曾因 v0.1.3/v0.1.4 用 `+1`（versionCode=1 < v0.1.2 的 3）导致覆盖安装被系统以"版本落后"拒绝。

## v0.2.0（M0.5+M1）增量

- **执行层本地优先**：本地通知（flutter_local_notifications，通知内「别再提」action）、UsageStats 屏幕使用（平台通道 + 可选无障碍）、系统日历只读空闲时段、OpenWeather 天气（坐标模糊化）、geolocator + 天地图逆地理编码；原始信号仅本地，不上传。
- **本地窗口引擎**：Dart 移植后端 window-engine 规则（含节奏/冷却，默认 72h），驱动本地通知。
- **离线队列**（sqflite）：capture/decision/profile 离线暂存，重连自动同步。
- **对话闭环**：聊天入口（「现在」页右上角）→ `POST /v1/jennifer/chat`。
- **全部页**：进行中/已收口分组、每行窗口理由、长按多选硬删（二次确认）、清空已收口（软归档）。
- **设置/账户**：时区变化提示、隐私说明修正、移除反打扰上限。（当时的忘记密码入口与「彻底注销（含 auth 账户）」已随 2026-10-07 换成 PlutoKeating 账号去掉：密码不再存在，「删除我的数据」只删 JellIt 的数据，账号在账号设置里管理。）
- **引导框架**：通用 feature-tour registry（onboarding v1，完成/跳过防二次触发，未来新功能复用）。
- **品牌**：Android/iOS 显示名统一 `J-nify`，启动图标品牌化（#FF5A4E + J）。
- **指标埋点**：capture/nudge_sent/nudge_opened/decision/rescue_action/complaint（匿名）→ `/v1/metrics/events`。

## v0.3.0（Jennifer 完整实现）增量

- **会话上下文纯客户端持久化**（`services/conversation_store.dart`，sqflite）：恢复最近一次会话，只存 user/assistant 文本消息；工具结果卡片与占位气泡不落库；服务端保持无状态。
- **流式对话（SSE）**：`ApiService.chatStream` 解析 `text/event-stream`（start/tool/delta/done/error）；`ChatScreen` 发送后立即插入 responding 占位气泡，首 token 原位增量渲染。
- **Markdown 渲染**：assistant 消息经持续维护的 `flutter_markdown_plus` 渲染；收到首个 SSE delta 后立即原位显示文本。
- **数据改动卡片 + 一键撤销（R9）**：chat 响应的 `toolResults` 中带 `action_id` 的改动渲染为卡片（事项/节奏/护栏/记忆/拆解），卡片带撤销按钮调 `POST /v1/jennifer/undo`；卡片仅活跃会话内展示，退出 App 或开新会话即失效。
- **本地引擎消费节奏策略**：`JenniferLocalEngine` 经 `GET /v1/rhythm` 按类目拉取 agent 写入的 `rhythm_policies`（替换硬编码 72h 冷却），本地通知真正跟随 agent 策略。
- **自动化验证**：16 项单元/widget 测试覆盖 SSE 解析、SQLite 会话恢复、流式占位与 delta、改动卡片/撤销、节奏策略解析；`integration_test/app_smoke_test.dart` 在 Android 模拟器验证安装启动到认证页。

## 当前工程状态（2026-08-30）

- `flutter analyze`：0 issues；`flutter test`：16/16。
- GitHub `Production Smoke` 已在启用 KVM 的 Android API 31 x86_64 模拟器完成构建、安装、启动并断言登录页标题。
- `permission_handler` 保持 12.x；13.x 需 compileSdk 37，当前 Flutter stable / 托管 Android SDK 链路不稳定，不作生产基线。
