# Android 双目标发行

> 状态边界（2026-12-03）：正式 `RELEASES` 已完成两槽首迁；`jellit-official-release` environment 已配置维护者审核、仅 `v*` tag、固定 origin 与独立发布 secret，同一轮换值已写入 Worker `PUBLISH_TOKEN`，受保护 `/state` 读回 generation 2。尚无首迁后的新 tag run，因此只能确认控制面已启用，**未来 tag 自动双发布仍未验收**。`WITHDRAW_TOKEN` 尚未配置，不能声称紧急撤回入口已启用。

入口是 [release-frontend.yml](../../.github/workflows/release-frontend.yml)。直接安装只用 APK；AAB 只给商店与 GitHub 归档。构建运行一次，签名后核对实际包名、versionName、versionCode 和唯一叶证书 SHA-256。APK 调 `apksigner` 和 `aapt`，AAB 用 JDK `JarFile` 读完每个 payload 并核对签名者，用固定摘要的 bundletool 解析 base manifest。AAB 的自签证书用发布者公钥指纹认定；没有验证 Play 审核或真机升级。

私有 `channels.json` 与正式 R2 保留 APK/AAB 及历史摘要，不删对象、不重写首迁索引。公开 `GET /api/releases/channels` 只投影 `purpose=install` 的 APK；已列入私有索引的 AAB 直链返回 403 `Play-upload asset is not available for direct download`，且不读取对象字节。官网只从公开投影选择 APK，不提供 AAB 链接。GitHub Release 继续保留 AAB 作为归档与 Play 上传资产。

`android-artifacts` 的 ID 同时交给两个 job，保留 30 天。GitHub 先建 draft，已有同名资产须摘要相同，缺哪件传哪件，确认两件摘要再公开；不带 `--clobber`。另一 job 只请求指定的 HTTPS writer，不跟随重定向，不下载 GitHub Release。任一目标失败：在**原 workflow run** 只重跑失败的发布 job。不要 re-run all、删除 tag 或覆盖旧 asset。Artifact 已过期时停止；只能人工从已留存、可复验的原签名字节恢复，不能重建后冒充同批。

## 官方桶与权限

- 一个后端：[jellit-api 配置](../../backend/wrangler.jellit-api.jsonc) 与[路由装配](../../backend/src/app.ts)。公开读 `/api/releases/*` 只接收 `RELEASES`，不接收 Authorization。下述写操作的路径都相对于 `/api/internal/releases`。宿主显式构造窄 Env，仅把私有发行桶 `RELEASES` 和两个权限值传给[处理器](../../backend/scripts/releases/writer.ts)，不传 D1、业务桶、DO 或管理员凭据。此处是代码权限边界，同一 Worker 中的受信代码仍共享一个运行环境。专桶不开 `r2.dev`；CI 无 Cloudflare、R2、部署或删桶凭据。
- `jellit-official-release` 受保护 environment 只给受审 tag 的 official job 提供 HTTPS `JELLIT_PUBLISH_ORIGIN`（同一 API 的固定 origin，无路径）和 `JELLIT_PUBLISH_TOKEN`，对应 Worker secret `PUBLISH_TOKEN`。[CI 入口](../../backend/scripts/release-api/runner.mjs) 只向固定发布路径传凭据，拒绝跟随重定向。独立 `WITHDRAW_TOKEN` 只给维护者，不能发布，不能发给 Actions。两种权限都可读取发行状态；CI 不能撤回。未授权请求在读取索引前拒绝。两个 secret 配成相同值时拒绝全部写者请求。保护 tag、environment 与入口；不要设置第二个 Worker、业务管理员 token 或公共写权限。
- 仅 GitHub 发布 job 使用短期 `GITHUB_TOKEN` 的 `contents: write`。Android 签名凭据继续只供构建，不传给两个发布 job。两组凭据不可互换。
- 选择 [Workers R2 binding](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/) 是因为 reader 校验 `R2Object.checksums.sha256`；自定义 metadata、S3 ETag 或 GitHub digest 字段都不能替代原生全包 SHA-256。首迁已通过正式 Cloudflare 入口保留原生摘要；当前 reader 只流式返回 APK，AAB 留在私有桶。条件冲突与上传恢复仍由本地真实 R2 运行时测试覆盖，新 tag 的线上写入须另行验收。

## 轮转、故障恢复与撤回

1. `POST /begin` 为版本不可变地创建 `publisher/vX.Y.Z.json`：记录实际摘要、发行序号（已核对的 versionCode）及读取到的前一代数/ETag。保留小回执，不保留第三版 payload。一个 CI concurrency group 用 `queue: max` 串行执行，避免只保留一个待运行 job；队列有上限，构建完成也可能乱序。过期的序号不改当前渠道；不能把 GitHub `latest` 或 tag 字典序当作发行顺序。
2. 对两件 `files/vX.Y.Z/app-release.*` 分别使用 R2 原生 SHA-256 和 create-only 条件上传。单件、单 PUT；不创建 multipart upload。每件 HEAD 核对原生摘要和大小。上传中断只产生私有候选，reader 没有索引引用。重新发送原 batch 时复用已校验对象；相同版本内容不同则冲突。
3. `POST /vX.Y.Z/commit` 重读当前代数、ETag 与两件对象，再用 R2 `onlyIf` 整体替换 `channels.json`。首版 `stable=null`，之后旧 preview → stable，新版 → preview。写入成功但丢回包时，原 batch 的 `begin` 查出**同一代、同一回执**已提交，跳过轮转，继续 clean。索引或回执不得手工覆盖/删除，也不配置生命周期过期。
4. `POST /vX.Y.Z/clean/N` 只认当前提交代数与回执。只列 `files/`，不删当前两版、后来准备的候选或无法确认归属的对象；每次删除前重读索引 ETag。允许删除的版本有永久回执，原始前置代数已失效，以后不能复用该键。只看到 `channels committed` 不代表清理成功：须看到 `cleanup confirmed` 并核对库存；进程被中断后重新跑当前提交的发布 job。409 表示重读再核对，不能拿新 ETag 给原意图重新盖章。
5. 紧急撤回：维护者凭撤回权限先 `GET /state`，取得代数和带引号的 `etag`。`POST /withdraw` 提交 `{"generation":N,"version":"vX.Y.Z"}`，`If-Match` 原样传回。写者条件替换为 N+1，将该版 `files` 清空并保留发行序号水位。缺条件或过期返回 412；读回 `/state` 和公开清单确认。旧版实体可能仍在私有桶，下轮退出两槽再回收；旧 URL 此时即应 404。撤回不影响公开 GitHub 归档。不要原样回灌旧索引或历史桶快照。
6. 若提交后清理中断、随后又撤回，旧提交的 `clean/N` 已失效。从仓库根独立运行 `node backend/scripts/release-api/runner.mjs --gc`；不需要再发新版、重建、tag 或签名包。此命令只读当前状态、以其 ETag 和代数请求受保护的 `POST /gc`，不推进渠道。412 时停止，重新核对状态。只有在确认版本回执、对象原生摘要及实时索引匹配后，才能删两槽之外的过期对象。

GitHub 留档门：已上传同摘要资产复用，缺件照常自动上传；若 502 遗留 `starter`、摘要冲突或状态有歧义，必须失败关闭，不自动删除或覆盖。没有按状态条件删除的保证，按 ID 复读也不能排除随后状态变化。维护者核对草稿、资产及同批原始字节并消除歧义后，只重跑原 GitHub job，不重建、不重跑 official、不回滚 R2。R2 上线切换单独审批，不以 GitHub 异常触发或取消。

首迁用公开 `v0.2.0/+5`、`v0.3.0/+6` 的原 APK/AAB，与各 tag 的 pubspec 和归档校验值核对，按此顺序通过同一个 writer 导入；不要重跑历史签名构建。迁移前确认是空的专桶，无其他写者；切换 CDN/官网和 reader 是独立的授权步骤。

## 本地复验

在 `backend/` 安装锁定依赖（Node 24）。`npm test -- scripts/releases/publisher.test.mjs` 启动隔离 workerd/Miniflare；只绑定临时发行 R2，无外网、业务配置或凭据。`python3 -B scripts/releases/workflow_test.py` 用 PyYAML 检查工作流依赖图，并演练 GitHub 上传中断后的不可变资产对账；它不发 GitHub 请求。

可选真实包路径：准备含 `v0.1.5/`、`v0.2.0/`、`v0.3.0/` 的目录，每个子目录内放原 GitHub Release 的两个文件。checkout 须包含三个历史 tag；准备 JDK 17、Python 3.11+、Android build-tools 36.0.0（`aapt`/`apksigner` 在 PATH）及 `bundletool-all-1.18.3.jar`。设置 `JELLIT_SIGNED_SAMPLES`、`BUNDLETOOL_JAR` 的绝对路径，再运行同一 `npm test`。测试执行真实验签、runner HTTP、R2 HEAD 与逐字节 GET，并验证最终只有 0.2.0/0.3.0 四个文件。为临时 R2 文件提供足够的 `TMPDIR` 空间。没有样包时此项明确 skip。

生产验收仍需：受保护 tag 的真实 Actions 两端独立失败/重试、Cloudflare 入口/权限/条件写、首迁数据回读、正式域与缓存撤回。模拟器的成功不能替代这些检查。

### GitHub 控制面取证与配置（仅维护者授权后执行）

以下读取命令不显示 secret 值；它们是「environment/secret/自动双发布已接通」的最小证据。须保存命令输出和对应 run ID，不能只保存截图中的绿色勾：

```bash
repo=PlutoKeating/Project.J-nify
environment=jellit-official-release
gh api "repos/$repo/environments/$environment" \
  --jq '{name,protection_rules,deployment_branch_policy}'
gh api "repos/$repo/environments/$environment/deployment-branch-policies" \
  --jq '.branch_policies[] | {name,type}'
gh secret list --repo "$repo" --env "$environment" --json name,updatedAt \
  --jq '.[] | select(.name=="JELLIT_PUBLISH_TOKEN")'
gh variable list --repo "$repo" --env "$environment" --json name,value,updatedAt \
  --jq '.[] | select(.name=="JELLIT_PUBLISH_ORIGIN")'
gh run list --repo "$repo" --workflow release-frontend.yml --event push \
  --json databaseId,headBranch,headSha,status,conclusion,url
```

若 environment 尚不存在，仓库所有者先核对 reviewer ID，再用仓库管理权限创建保护和仅允许 `v*` tag 的部署策略；不要用此 PUT 覆盖一个未读过的现有 environment：

```bash
repo=PlutoKeating/Project.J-nify
environment=jellit-official-release
reviewer_id="$(gh api users/PlutoKeating --jq .id)"
jq -n --argjson id "$reviewer_id" '{wait_timer:0,prevent_self_review:false,
  reviewers:[{type:"User",id:$id}],
  deployment_branch_policy:{protected_branches:false,custom_branch_policies:true}}' \
  > /tmp/opencode/jellit-official-release.json
gh api --method PUT "repos/$repo/environments/$environment" \
  --input /tmp/opencode/jellit-official-release.json
gh api --method POST "repos/$repo/environments/$environment/deployment-branch-policies" \
  -f name='v*' -f type='tag'
```

配置发布 origin 与同一份发布 token 需要 GitHub Actions environment-secret 写权限，以及仅目标 `jellit-api` Worker 的 Scripts 写权限；不需要 R2 管理、账号管理或其他 Worker 权限。命令都从隐藏输入读值，不回显秘密。`WITHDRAW_TOKEN` 必须另行生成，只进入 Worker secret，不能进入 GitHub：

```bash
repo=PlutoKeating/Project.J-nify
environment=jellit-official-release
read -r -p 'JELLIT_PUBLISH_ORIGIN (https origin only): ' JELLIT_PUBLISH_ORIGIN
python3 -c 'import sys,urllib.parse as u; x=u.urlsplit(sys.argv[1]); assert x.scheme=="https" and x.netloc and not x.path.strip("/") and not x.query and not x.fragment' "$JELLIT_PUBLISH_ORIGIN"
gh variable set JELLIT_PUBLISH_ORIGIN --repo "$repo" --env "$environment" --body "$JELLIT_PUBLISH_ORIGIN"
read -r -s -p 'JELLIT_PUBLISH_TOKEN: ' JELLIT_PUBLISH_TOKEN; printf '\n'
printf '%s' "$JELLIT_PUBLISH_TOKEN" | gh secret set JELLIT_PUBLISH_TOKEN --repo "$repo" --env "$environment"
printf '%s' "$JELLIT_PUBLISH_TOKEN" | (cd backend && npx wrangler secret put PUBLISH_TOKEN --config wrangler.jellit-api.jsonc)
unset JELLIT_PUBLISH_TOKEN
read -r -s -p 'independent WITHDRAW_TOKEN: ' WITHDRAW_TOKEN; printf '\n'
printf '%s' "$WITHDRAW_TOKEN" | (cd backend && npx wrangler secret put WITHDRAW_TOKEN --config wrangler.jellit-api.jsonc)
unset WITHDRAW_TOKEN
```

最后推一个版本号和 versionCode 都递增的新 tag；只有同一 run 的 `Create GitHub Release` 与 `Publish official channels` 都成功，且前者资产摘要等于 `release.json`、后者日志同时出现 `channels committed` 与 `cleanup confirmed`，才构成未来 tag 自动双发布证据。不要为取证重切旧 tag。

Git Builds 的 `npm run test:jellit-api` 还会从候选 Wrangler 配置打包，启动本地预构建 Worker，用 CI 的同一个入口将三批上传到真实本地 R2。未提供签名包时使用测试字节。设置上面的样包变量即可走真实验签；若同时提供 `PLAYWRIGHT_MODULE` 且已 `website npm run build:pages`，会用 Chromium 点击默认稳定版、自选预览版、撤回后原页刷新的预览版，校验每次实际下载的字节。`RELEASE_CHANNELS_EVIDENCE` 可指定写出本轮公开清单以校验 JSON Schema。所有测试写入仅限本地临时绑定。

本地集成记录（reader `99e5fce`、publisher `be39141`）：已复用 `v0.1.5/+4`、`v0.2.0/+5`、`v0.3.0/+6` 的原签名包。第三次提交后中断清理，此时 `files/` 有六件；撤回后旧提交/旧清理为 409，过期 GC 条件为 412。使用集成 CLI 实际子进程（临时可信 TLS、路径不重写）执行 `--gc`，读取 `/api/internal/releases/state` 并提交 `/api/internal/releases/gc`，代数保持 4，库存剩当前两版本四件。旧 APK 仍在私桶但 GET/HEAD/Range/条件请求均 404。浏览器在同一文档完成三次验摘要的下载；故意破坏索引摘要后清单 503、页面无下载链接。GitHub 草稿 `starter` 的 502 恢复使用本地 `gh` 替身，未访问真实 Release。

## 同一提交上线的授权顺序

1. 本地已记录的控制面事实（eWave `b037ebb`，`docs/deploy/cloudflare-accounts.md`）：正式域 `jellit.plutokeating.beer` 在 Git Pages `jellit-site`，生产分支 `feature/edge@eefbf4c`。旧 `jnify.plutokeating.beer` 的生产自定义域仍指向 `j-nify-backend`。最近一次路径 Route 快照为空；新域曾对动态请求返回首页 HTML。发布前重新核对生产分支、预览监听、实际 Worker 名称、域名归属与路径，不以本地配置替代控制面。`jellit-web` 已删除。
2. 审查一个包含 reader、publisher 和权限装配的 Git 提交历史（含共同基线至集成 HEAD 的全部差异），不搬文件。核对 `main` 和 `feature/edge` 都是该提交祖先；远端如有分歧先重新集成、重验。按[无域 API 门](jellit-api-builds.md)处置旧发布触发器、DO 连续性与备份，经授权让 `main` 引用受审提交并接入 `jellit-api` Builds（显式配置、无 cron、无全站路由）。此时保持 Pages 分支不变，不打 tag。不得从旧 `wrangler.toml` 发布，也不恢复旧部署 Action。
3. 经授权配置私有专桶、分权凭据、对 CI/维护者受保护的窄写入口到同一 API。在隔离入口检查桶无旧写者、体积上限、原生摘要、条件写和撤回；用原签名批次按序首迁，不重建或重签。仅将正式域 `/api/releases/*` 交给该 API，写路由另受保护。核对私有桶仍有四件 APK/AAB、公开 channels 只含两件 APK、APK 全包 SHA 与 Range、AAB 403、旧链接与缓存；`/download`、`/auth/verify` 留在 Pages，旧业务 API/cron 不随此步骤切流。检查不通过就停止。
4. API 与发行数据通过后，由维护者把 `jellit-site` 的生产分支 `feature/edge` 快进到**同一受审提交**，保留 Pages 的 Git 构建，再核对其部署 commit、深链、默认 stable、选择 preview 及刷新。不要 cherry-pick 网站文件、运行 Direct Upload 或重建 Android。此后 tag 流程使用同一 artifact ID；只重试原运行失败的发布 job。回退时先停发并恢复前一 Pages 部署、隔离新路由或撤回受影响发行；保留回执，不回写旧索引，不更动旧业务库。
