<div align="center">

# 🟠 JellIt

**Jennifer 说：「不急，但我帮您盯着。」**

把「不急、但会忘」的小事交给她，她会在真正顺手的那一刻，轻轻提醒你。

JellIt（旧名 J-nify）是 eWave 产品系列的行动端：让事情慢慢成形，让你多一点 J。

[English](README_EN.md) · [官网](https://jnify.plutokeating.beer) · [AGPL-3.0](LICENSE)

</div>

---

## 你有没有过这样的死循环？

> 不紧急 → 放一边 → 彻底消失 → 死线 panic → 完蛋

P 人不是不想做好，是很多事**一旦放下就真的会蒸发**。拖到最后一晚再通宵，或者干脆忘到天荒地老。

传统待办 App 的解法是「**到点响铃 + 逾期红字羞辱**」。但这只会让你更焦虑、更想关掉通知。

**JellIt 走一条完全不同的路。**

## Jennifer 不是闹钟，她是一个会「盯」的秘书

她不会给你设一个「下午 3 点必须做」的闹钟。她把你的每件事放在后台**低电量漂浮**，然后等一个真正的**顺手窗口**：

| 信号 | 她会在什么时候出现 |
| --- | --- |
| 📅 日历空档 | 你正好有空的那 15 分钟 |
| ☀️ 天气 | 连续晴天微风，适合晒被子 |
| 📍 顺路 | 你正要出门，楼下就是快递柜 |
| 📱 使用状态 | 你刷手机刚满 20 分钟，顺手回条消息 |
| ⏳ 死线距离 | 还剩 10 天，来得及，不是来不及 |

而且每次冒出来，她都会告诉你**为什么是现在**——没有理由，她就不出现。

> 💡 **核心原则：** Jennifer 不解决「自律」，她解决「时机」和「阻力」。她让下一步小到 30 秒就能做完，并永远给你留一条体面的退路。

## 一句话，交给 Jennifer

打开 App，你只需要说一句：「月底还信用卡」「有空把被子晒了」「帮我记着回小明」。

她记下，然后消失。等到**真正顺手**的那一刻，再带着理由和选项出现：

- ✅ **现在做** —— 顺势把这个小坑填了
- ⏰ **晚点，换个窗口** —— 她真的不再烦你
- 🚪 **这件事算了** —— 体面收口，不羞辱
- 🛟 **帮我兜底** —— 写延期申请 / 上门取件 / 替代表达

## 为什么叫 JellIt？

**JellIt 是产品与仓库的名字**。`jell` 表示事情与计划逐渐清晰、成形、变得有组织；`J` 保留「P 人一点一点变 J」的意思；`It` 与 SayIt / GleanIt 构成 eWave 产品系列。**J-nify 是旧名**，只保留在兼容工程标识与历史档案里。

**Jennifer** 是这款 App 里的智能体，也是品牌的吉祥物。她是一位真正**懂 P 人的 J 人助理**：不替你逼出纪律，而是把 J 人的秩序感，翻译成 P 人也能舒服接受的「**时机提醒**」。她的名字与「不急，我帮您盯着」的承诺保持不变。

## eWave 产品系列

JellIt 与 SayIt、GleanIt、eWave Core 同属 eWave 产品系列，各自有独立入口和完整主路径：

- **SayIt** 负责多模态采集与记录；用户本人的待办与行动承诺可以自动托付给 JellIt。
- **JellIt** 负责行动事项、机会窗口、触达与结果回采，是已托付事项的唯一行动写者和唯一主动提醒者。Jennifer 的人格、对话与私有记忆留在 JellIt，不随连接迁出。
- **GleanIt** 负责长期人格 / 记忆治理与宿主供给；只经授权读取 JellIt 的行为结果，不拥有 Jennifer 的可写人格。

行动链（SayIt → JellIt → SayIt）、结构链（SayIt → GleanIt）与行为链（JellIt → GleanIt）属于已批准的产品系列设计，**尚未实现**。三产品统一使用 CausallyID 的 `issuer` / `sub`；首版由用户显式建立连接映射，不按邮箱或 `sub` 自动合并。

仓库统一命名为 `PlutoKeating/Project.JellIt`；OIDC scope 与 client ID 使用 `jellit.*` / `jellit-app` / `jellit-web`。`jnify` 包名、数据库名、旧服务目录与历史 URL 作为兼容标识继续保留。

## 工程实现

| 层 | 技术 | 说明 |
| --- | --- | --- |
| 前端 | Flutter (Dart) + flutter_appauth | 登录 CausallyID 账号（OIDC 授权码 + PKCE）；三屏 UI + 录入/决策闭环；当前线上地址 `https://jnify.plutokeating.beer`（切流目标 `jellit`） |
| 后端 | **Cloudflare Worker**：TypeScript + Hono | 新 API 通过 Workers Builds 从 `main` 发布 |
| 数据 | **每用户 Durable Object + D1 + R2** | DO SQLite 存事项/窗口/触达/决定/行为事件；D1 存账号、设备、到期索引与配置；R2 存附件与导出。旧 `jnify-data`（`data/`）冻结只读，只保留退役前的一次性配置回填 |
| 账号 | **CausallyID**（`id.causally.xyz`） | 三产品统一账号：邮箱验证码 / 通行密钥 / GitHub，没有密码 |
| 建模 | SPEC §6 的 15 个实体 | USER / ITEM_COMMITMENT / OPPORTUNITY_WINDOW / NUDGE / DECISION … |

**运行时密钥**只在后端：旧 `JNIFY_DATA_URL` + `JNIFY_DATA_KEY` 仅用于退役前的一次性配置回填（CF Worker secrets），回填后删除；请求路径只依赖 D1 / R2 / DO 绑定。App 不持有任何服务端密钥；仓库无明文密钥。

**数据存放（如实说明）**：事项、决定、记忆、节奏策略存在每用户 Durable Object（Cloudflare 的 SQLite）里，D1 只存索引与元数据，R2 存附件；每个请求都核对是本人 CausallyID 账号。Jennifer 用模型时要看到事项内容，GleanIt 的运行时在你授权后也要能读。原始信号（日历 / 天气 / 位置 / 使用情况）只在设备上处理。旧服务器上的历史数据保留在冻结卷中，不再接收新写入。

## 快速开始

**后端（本地开发）：**

```bash
cd backend
npm ci                                  # 安装依赖
cp .dev.vars.example .dev.vars
npx wrangler d1 migrations apply jellit --local   # 本地 D1
npx wrangler dev                        # 本地起 Worker（DO / D1 / R2 都在本机模拟）
```

`data/` 不再参与日常开发；只有执行退役前的一次性配置回填时才需要临时启动旧服务，见 [`data/LEGACY.md`](data/LEGACY.md)。

**后端（部署）**：[Git 接入与验收](docs/devops/jellit-api-builds.md)。默认候选无路由、无 cron，不修改旧 Worker。同一 API 的[分阶段正式配置与联合验收](docs/devops/product-final-acceptance.md#正式配置与启用顺序待执行)须经维护者显式启用。

**前端（Flutter）：**

```bash
cd frontend
cp .env.example .env                    # 可选：覆盖 BACKEND_BASE_URL（生产默认已内置）
flutter pub get
flutter run
# 发布安装包：见 docs/devops/release.md（打 tag vX.Y.Z 自动出 APK/AAB 并发布 GitHub Release）
```

📖 完整说明见 [`docs/QUICK_START.md`](docs/QUICK_START.md)。

## 仓库结构

```
frontend/      Flutter 客户端（登录 + 三屏 + 录入/决策闭环）
backend/       Cloudflare Worker 后端（TS + Hono；DO + D1 + R2）
data/          旧 jnify-data 数据服务（冻结只读；见 data/LEGACY.md）
docs/          文档：SPEC / ARCHITECTURE / API / QUICK_START / HANDOVER
docs/devops/   发布规范 / 告警 SMTP / 密钥台账
.github/       GitHub Actions（CI / App 发布 / 生产冒烟）
LICENSE        AGPL-3.0
```

## 文档

- 📘 [`docs/SPEC.md`](docs/SPEC.md) —— 产品完整立项 Spec（数据模型 / 架构 / 交互 / 验收）
- 🏛️ [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) —— 系统架构
- 🔌 [`docs/API.md`](docs/API.md) —— REST API
- 🚀 [`docs/QUICK_START.md`](docs/QUICK_START.md) —— 快速开始
- 🗂️ [`docs/HANDOVER.md`](docs/HANDOVER.md) —— 项目状态交接（2026-08-30 的实现/部署/运维快照）
- 🤖 [`docs/JENNIFER_AGENT_REPORT.md`](docs/JENNIFER_AGENT_REPORT.md) —— Jennifer agent 设计与实现现状记录（LLM 调用构建 / prompt / 记忆 / 会话 / 人格设定 / 实测与缺口）
- 📐 [`docs/compose/specs/2026-08-29-jennifer-agent-complete-spec.md`](docs/compose/specs/2026-08-29-jennifer-agent-complete-spec.md) —— Jennifer agent 完整实现需求 Spec（官方文档集 / MCP 风格上下文 / 结构化记忆 / 流式 / 改动卡片与撤销 / admin 管理面）
- 📋 [`docs/DECISION_QUESTIONNAIRE.md`](docs/DECISION_QUESTIONNAIRE.md) —— 产品决策问卷（v0.1.5 全链路审视汇总，已人工填写并定案）
- 📌 [`docs/DECISION_REGISTER.md`](docs/DECISION_REGISTER.md) —— 决策定案登记（权威定案 + 缺口登记 + 凭据指引）
- 🗺️ [`docs/compose/plans/2026-08-29-v020-m0.5-m1-implementation.md`](docs/compose/plans/2026-08-29-v020-m0.5-m1-implementation.md) —— v0.2.0 实施计划
- 🕳️ [`docs/GAPS.md`](docs/GAPS.md) —— 缺口登记（暂不实现，条件成熟时补齐）

> 文档时效性：`README` / `ARCHITECTURE` / `API` / `QUICK_START` / `data/README` / `docs/devops/*` 描述当前实现与运维状态；`docs/compose/plans|specs|reports` 与 `DECISION_QUESTIONNAIRE` 是带日期的过程档案，保留当时语境，不作为当前运维手册。[`docs/HANDOVER.md`](docs/HANDOVER.md) 停在 2026-08-30；2026-10-07 起数据与登录已换（见 `ARCHITECTURE` 与 `DECISION_REGISTER` §七），其中 Supabase 相关内容已过时。

## 官网

产品落地官网（当前线上）：[https://jnify.plutokeating.beer](https://jnify.plutokeating.beer)。切流目标为 `https://jellit.plutokeating.beer`，步骤见 [`docs/devops/cutover.md`](docs/devops/cutover.md)。

- 源码：`website/`（Vite + React + TypeScript + React Router + Tailwind CSS 4）
- Web 应用候选入口：`/app`；CausallyID 换票回调：`/app/auth`。`/auth/verify` 仍只说明旧邮件链接已退役。[权限、同源路由前置及最终验收场景](docs/devops/canonical-web-app.md)。
- 内容：首页 / 功能详解 / 下载页。下载页从同源 `/api/releases` 读取稳定版与预览版，只提供可直接安装的 APK；AAB 保留为 GitHub/R2 归档与 Play 上传资产，不进入公共下载选择。[发行与切换门](docs/devops/official-android.md)列出已连接的 Pages 分支和受保护发布入口。
- 官网 `jellit.plutokeating.beer` 由 `jellit-site` 通过 Git 构建；旧 `jnify.plutokeating.beer` Worker 继续服务。API 路由另行验收。
- 本地预览：`cd website && npm ci && npm run dev`
- 详细部署与自定义域名配置：[`docs/devops/website-deploy.md`](docs/devops/website-deploy.md)

## CI/CD 与发布

- ✅ **CI 门禁**（`.github/workflows/ci.yml`）：push / PR 自动并行校验 —— 冻结数据服务的测试+类型检查、后端单测+类型检查（含真实 Worker + 本机假 JWKS 的集成路径）、前端静态分析+测试、官网测试+lint+构建。
- 🩺 **生产冒烟**（`.github/workflows/smoke-production.yml`）：每日及手动执行官网/后端/只读 Admin API 检查，并在 Android 模拟器验证 App 可安装启动到认证页。
- 📦 **前端自动打包发布**（`.github/workflows/release-frontend.yml`）：推送 tag `vX.Y.Z` 触发，校验 tag 与 `frontend/pubspec.yaml` 的 version 一致后，构建 Android APK/AAB（ubuntu，**固定 release keystore 签名**）并发布 GitHub Release；iOS 归档（xcarchive，macos，未签名需 Apple 证书）。⚠️ `pubspec.yaml` 的 `+N`（=`versionCode`）必须随发版单调递增（曾因降级致覆盖安装被拒），流程详见 [`docs/devops/release.md`](docs/devops/release.md)。
- **后端发布**：仅 Workers Builds；GitHub Actions 不部署 Worker，也不执行远端 D1 迁移。
- 🗄️ **旧数据服务**：`data/` 冻结只读，生产数据与卷保留；退役顺序（先回填、核对 `admin_config`、再关停）见 [`data/LEGACY.md`](data/LEGACY.md) 与 [`docs/HANDOVER.md`](docs/HANDOVER.md)。
- 📧 **告警邮件**：Worker 告警经 SMTP 发出，见 [`docs/devops/smtp.md`](docs/devops/smtp.md)。登录不再发邮件链接（验证码由 CausallyID 账号服务发送）。
- 🔐 **密钥台账**：所有 prod 密钥以 GitHub Actions Secrets / Cloudflare Worker Secrets / 服务器上的 `data/.env` 存储，仓库内无明文密钥，见 [`docs/devops/SECRETS_REGISTRY.md`](docs/devops/SECRETS_REGISTRY.md)。

## 路线图

- ✅ **M0 骨架**（**v0.1.x 已发布**） — 录入 → 漂浮 → 手动窗口 → 四选项闭环；账户/设置/邮件深链/会话 30 天（v0.1.5）。
- ✅ **M0.5 + M1（v0.2.0 已发布，2026-08-29）** — 本地提醒执行层（本地通知 + 别再提）、四信号源（屏幕使用/系统日历/天气/位置，本地处理）、本地窗口引擎、离线队列、自然语言对话（Jennifer agent harness）、admin 管理面板（LLM 多 provider 热加载 + 告警）、提醒节奏策略、匿名指标与闭环率。旧指标/成本看板已为退役 jnify-data 做准备而移除。
- ✅ **M2 Jennifer 大脑（v0.3.0 已发布）** — 官方文档集（identity/workflow/tools + skill，admin 在线编辑热重载）、结构化记忆与用户记忆文档、MCP 风格本地数据原文、流式对话、数据改动卡片一键撤销、admin 文档/记忆/playground、工具集 15 个（含兜底草稿 LLM 化）。
- ⏳ **M3 灰度** — 种子用户招募与分发后续进行；旧闭环率/成本看板已为退役 jnify-data 做准备而移除。

> **功能状态标注规范（H2）**：✅ 已发布 · 🚧 进行中 · ⏳ 规划中。只有已发布能力进入官网正文；规划中能力只进路线图。详见 [`docs/DECISION_REGISTER.md`](docs/DECISION_REGISTER.md)。

## 开源协议

本项目采用 [**GNU AGPL-3.0**](LICENSE) 开源许可证。完整协议原文见根目录 `LICENSE`。
