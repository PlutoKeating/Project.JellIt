# AGENTS.md — JellIt（仓库 Project.J-nify）

> 全局规范见 `.agents/AGENTS.md`。开工前先读它，再读本文件。

## 这个仓库是什么

JellIt（旧名 J-nify）是 eWave 产品系列的行动端：用户把「不急但会忘」的小事交给品牌人格 Jennifer，她在真正顺手的时机带着理由回来触达，并把完成、延期、放弃与兜底结果回采。`jell` 表示事情与计划逐渐清晰、成形；`J` 保留「P 人一点一点变 J」的意思；`It` 与 SayIt / GleanIt 构成系列。**J-nify 是旧名**，只保留在仓库名、工程标识与历史档案里。

Flutter 客户端把小事交给智能体 Jennifer，后端（Cloudflare Worker + 每用户 Durable Object）、D1 与 R2 保存事项、窗口、触达与决定；旧 jnify-data 数据服务冻结只读。

公开名与工程名分层：OIDC scope 与 client ID 用 `jellit.*` / `jellit-app` / `jellit-web`；`jnify-data`、包名、数据库名、仓库 `PlutoKeating/Project.J-nify` 与历史 URL 是兼容标识，不随公开品牌改名。

## 产品系列与依赖方向

本仓库是 eWave 产品系列中的行动端，与 SayIt、GleanIt、eWave Core 并列：

- **SayIt**：多模态采集与记录，拥有原始记录、来源与子树快照。
- **JellIt**：拥有行动事项、机会窗口、触达、决定、节奏与行动结果；是已托付事项的唯一行动写者与唯一主动提醒者。**Jennifer 的人格、对话方式与私有记忆留在 JellIt**，不因连接迁出，也不成为其他 Agent 的公共人格。
- **GleanIt**：长期人格 / 记忆治理与宿主供给；只经授权读取 JellIt 的行为结果，不拥有 Jennifer 的可写人格。
- **eWave Core**：公共数据结构、图算法与契约。

三条连接属于已批准的产品系列设计，**尚未实现**：

- 行动链：SayIt 用户待办自动托付 JellIt，JellIt 回传行动回执。
- 结构链：SayIt 结构与子树快照进入 GleanIt。
- 行为链：JellIt 行为结果流进入 GleanIt。

账号与路由以产品系列架构为准：三产品统一使用 CausallyID 的 `issuer` / `sub`；首版由用户显式建立连接映射，不按邮箱或 `sub` 自动合并。每条 GleanIt 连接显式绑定一个 `agent_id`，不默认进入所有 Agent 可读的公共池。设计依据为 eWave ADR-017 与产品系列架构 v1。

## 命令

- 安装：`cd backend && npm ci && cd ../website && npm ci && cd ../frontend && flutter pub get`；只跑冻结数据服务测试时再 `cd data && npm ci`
- 验证：`cd backend && npm test && npm run typecheck`（真实 DO/D1/R2 用 `npm run test:workers`）；`cd frontend && flutter analyze && flutter test`；`cd website && npm test && npm run lint && npm run build`；冻结数据服务回归 `cd data && npm test && npm run typecheck`
- 本地运行：`cd backend && cp .dev.vars.example .dev.vars && npx wrangler d1 migrations apply jellit --local && npx wrangler dev`；官网 `cd website && npm run dev`；App `cd frontend && cp .env.example .env && flutter run`。`data/` 只在退役前一次性配置回填时临时启动。

## 目录

| 目录 | 装什么 | 生命周期 |
|---|---|---|
| `backend/` | Cloudflare Worker 后端（TS + Hono，`src/`、`test/`、`wrangler.toml`） | 长期 |
| `frontend/` | Flutter 客户端（`lib/`、`test/`、`android/`、`ios/`、`web/`、`docs/`） | 长期 |
| `data/` | 旧 jnify-data 数据服务（Node + Hono + node:sqlite，Docker）；冻结只读，生产数据与卷保留，只在退役前配置回填时临时启动 | 冻结 |
| `docs/` | 产品与工程文档；`docs/compose/` 是带日期的计划/规格/报告档案 | 长期，档案只读 |
| `website/` | Vite + React + Tailwind 官网，随 Worker 一起部署 | 长期 |
| `.github/` | CI、后端/官网部署、App 发布、运维与生产冒烟工作流 | 长期 |
| `node_modules/`（`backend/`、`data/`、`website/` 下） | 依赖安装产物 | 随时重建，已 gitignore |

## 文档地图

- 总览：`README.md`、`README_EN.md`
- 系统架构：`docs/ARCHITECTURE.md`
- REST API：`docs/API.md`
- 快速开始：`docs/QUICK_START.md`
- 产品 Spec：`docs/SPEC.md`
- 决策定案：`docs/DECISION_REGISTER.md`、`docs/DECISION_QUESTIONNAIRE.md`
- 交接快照：`docs/HANDOVER.md`（停在 2026-08-30，Supabase 部分已过时）
- 缺口：`docs/GAPS.md`
- Jennifer agent：`docs/JENNIFER_AGENT_REPORT.md`、`docs/compose/specs/2026-08-29-jennifer-agent-complete-spec.md`
- 运维：`docs/devops/release.md`、`docs/devops/SECRETS_REGISTRY.md`、`docs/devops/smtp.md`、`docs/devops/website-deploy.md`
- 前端模块：`frontend/docs/README.md`、`frontend/docs/ARCHITECTURE.md`、`frontend/docs/QUICK_START.md`
- 旧数据服务：`data/LEGACY.md`、`data/README.md`

## 本地硬约束

- `main` 是生产分支：push 改动 `backend/**` 或 `website/**` 会由 `.github/workflows/deploy-backend.yml` 自动 `wrangler deploy` 上线；下方「分支工作流」一节与这条实际部署路径不一致，以工作流为准。
- App 发布只认 `frontend/pubspec.yaml` 的 `version`，tag 必须等于 `v<name>`；`+N`（versionCode）必须严格递增，当前最大 `+6`。
- 仓库是 public：任何密钥明文不得入库。prod 密钥只在 GitHub Actions Secrets、Cloudflare Worker Secrets、服务器上的 `data/.env`；本地 `backend/.dev.vars`、`data/.env`、`frontend/.env` 均已 gitignore。
- `node_modules/`、`website/dist/`、`backend/.wrangler/`、`data/.dev/` 都是产物，不入库。
- 前端 App 不直连数据面，只经 Worker API；`JNIFY_DATA_KEY` 只用于退役前的一次性配置回填，请求路径不读取。

## 谁能授权

- 生产发布：仓库维护者 PlutoKeating 本人（push `main` 触发 Worker + 官网部署；推 tag `vX.Y.Z` 触发 App 发布；旧数据服务冻结，关停需维护者授权）
- 改仓库可见性：GitHub 仓库所有者 PlutoKeating

---

# AGENT.md

给专业 Agent 的开发规范。本文件约束所有由 AI Agent 执行的项目开发、整理、修复、文档和交付工作。

---

## 1. 开工前强制阅读流程

每一个用户需求开始操刀前，Agent 必须先阅读并理解项目文档。没有完成本节阅读，不得开始修改文件。

### 1.1 必读根目录文档

每次需求开始前必须阅读：

- `README.md`
- `docs/ARCHITECTURE.md`
- `docs/API.md`

如任务明显涉及启动、环境、部署或本地运行，还必须阅读：

- `docs/QUICK_START.md`（若存在）

### 1.2 必读模块文档

如果任务涉及某个二级核心模块，Agent 必须阅读该模块目录文档，以 `**/docs/README.md` 和 `**/docs/ARCHITECTURE.md` 为主，例如：

- 前端任务：阅读 `**/frontend/docs/README.md`、`**/frontend/docs/ARCHITECTURE.md`
- 后端任务：阅读 `**/backend/docs/README.md`、`**/backend/docs/ARCHITECTURE.md`
- 其他任务同理

如任务涉及模块启动、环境变量、脚本或部署，还必须阅读该模块的：

- `**/docs/QUICK_START.md`（若存在）
- `**/.env.example` / `**/.dev.vars.example`（若存在；后端现用 `.dev.vars.example`，`.env.example` 已随 Python 后端移除）
- 相关脚本

如任务涉及容器化部署，还必须阅读：

- `**/Dockerfile`
- `**/docker-compose.yml`
- `**/.dockerignore`

### 1.3 阅读后的执行要求

Agent 必须把文档中确认的项目结构、API 约定、模块边界、环境变量和已有工作流作为实现约束。不得凭记忆、猜测或通用经验覆盖本项目文档。

与最新的实际源码/配置/目录树结构相比，**文档缺失、过时或互相矛盾时有发生**，一切信息必须以最新的实际现有代码内容为准，如遇此类情况，Agent 必须先说明冲突，再基于当前代码和用户最新要求做最小必要变更。

---

## 2. 核心职责

Agent 的目标不是“尽快改完”，而是在本地完成可追踪、可回滚、可审查的工程变更。

必须做到：

- 先理解当前仓库结构、现有代码风格、已有文档和用户的最新要求。
- 只修改与任务直接相关的文件，不做无关重构。
- 每次改动后进行必要的本地验证，例如结构检查、类型检查、测试、构建或人工可读核对。
- 在回复用户时说明做了什么、哪些检查通过、哪些检查无法执行以及原因。

---

## 3. 所有工作或修改必须要与本地 Git 仓库同步

### 3.1 必须本地提交所有变更

对于任何本地文件的修改或增删，**必须全部进行git仓库同步检查**，理解是否应当将新增文件添加到gitignore/dockerignore，或者添加到commit

```bash
git diff 
git add <changed-files>
git commit -m "<clear local commit message>"
```

执行原则：

- 一个逻辑变更一个提交。
- 文档整理、结构调整、功能修改、修复问题应尽量分开提交。
- 提交信息必须说明真实意图，不允许使用 `update`、`fix`、`misc` 这类无法审查的消息。
- 提交前必须检查变更范围，避免把 `.env`、构建产物、依赖目录、缓存、本地数据库等内容纳入提交。
- 如果当前环境缺少 Git 命令，应明确告知用户，并继续保证文件变更本身可审查。

### 3.2 永远禁止任何 untracked 文件存在

对于任何含有文件改动的工作，必须在工作完成后**立即检查git status**
必须确保不存在“untracked files”或“uncommited且not-ignored files”

你需要思考预期之外的untracked files的来源，典型的来源是运行configure类操作后自动生成的config文件，需要你自行判断是否添加到ignore或commit

如果存在 **非常确定与你先前工作完全无关的文件改动** ，则需要在其他工作全部完成后的最后询问用户如何后续处理

### 3.3 Agent 高效且谨慎的 push 原则

为方便开发与运维，Agent 可以执行push工作，但 **需要遵守以下的 push 规则**

其一，Agent 可以对 **非 main 分支（或：非特定的生产分支）** 执行远程推送命令，包括但不限于：

```bash
git push -u xxx <feature-branch>
```

其二，Agent 可以 **在经过用户当下最新的显式授权时（该授权可能在附近的上下文中提出，此时无需询问）** 对 **main 分支（或：特定的生产分支）** 执行远程推送命令，包括但不限于：

```bash
git push
git push -u xxx main
```

其三，Agent 严令禁止在 **未二次确认授权时** 执行任何破坏性的远程推送命令，包括但不限于：

```bash
git push --force
git push --force-with-lease
```

原因：

- 远程分支会影响多人协作和发布流水线。
- 推送可能触发 CI/CD、部署、合并规则或生产流程。
- 远程发布权必须由人类开发者或项目维护者控制。

Agent 在本地完成 commit后，是否 push、何时 push、push 到哪个远程分支，必须由 Human 决定并执行。

再次强调，该 Human 授权在不清晰时需要立即停止工作并询问，在授权清晰时无需询问，直接执行，执行后需要详细汇报 push 工作的细节和涉及范围

---

## 4. 分支工作流

本项目采用面向多人协作的标准环境流：

```text
personal feature branch -> staging branch -> production branch
```

Agent 必须默认理解以下含义：

- `feature/<name>` 或个人特性分支：开发和修复的工作区。
- `staging`：集成验证分支，对应预生产或测试环境。
- `production`：生产发布分支，只接受已经验证并批准的变更。

Agent 的工作边界：

- 可以在当前本地分支上修改、暂存、提交。
- 不得自行把变更合并到 `staging` 或 `production`。
- 不得自行创建远程分支或推送远程。
- 如果用户要求涉及 `staging` 或 `production`，必须先说明风险，并只在本地准备变更。

---

## 5. ！！！本地开发规范

！！！修改前：

- 完成“开工前强制阅读流程”。
- 查看相关配置文件、入口文件、类型定义和调用链。
- 确认任务范围，避免误改其他模块。
- 检查当前工作区是否已有用户未提交改动，不得回滚不属于自己的改动。

！！！修改中：

- 保持改动小而清晰。
- 复用现有模式和依赖，不轻易引入新框架。
- 不把密钥、令牌、私有地址、个人机器路径写入仓库文档或源码。
- 不提交 `.env` 的真实内容，只维护 `.env.example` 模板。

！！！修改后：

- 执行与改动匹配的验证。
- 检查目录结构是否符合项目约定。
- **必须进行依赖列表文件与编译/部署等配置文件或脚本的更新**，严格遵循当前代码内容，不要缺失或包含旧内容
- **必须进行文档更新**，文档范围为全局文档与你修改涉及模块（前端/后端/开发者前端）的修改，严格按照你的代码修改与当前最新的代码内容更新文档，不要缺失或包含旧内容
- **必须进行git仓库同步**，本地 `git add` 和 `git commit`，保持审查边界清晰。
- 回复用户时列出文件、验证结果和未完成风险。
