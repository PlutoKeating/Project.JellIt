# Android 双目标发行（未部署候选）

入口是 [release-frontend.yml](../../.github/workflows/release-frontend.yml)。直接安装只用 APK；AAB 只给商店。构建运行一次，签名后核对实际包名、versionName、versionCode 和唯一叶证书 SHA-256。APK 调 `apksigner` 和 `aapt`，AAB 用 JDK `JarFile` 读完每个 payload 并核对签名者，用固定摘要的 bundletool 解析 base manifest。AAB 的自签证书用发布者公钥指纹认定；没有验证 Play 审核或真机升级。

`android-artifacts` 的 ID 同时交给两个 job，保留 30 天。GitHub 先建 draft，已有同名资产须摘要相同，缺哪件传哪件，确认两件摘要再公开；不带 `--clobber`。另一 job 只请求指定的 HTTPS writer，不跟随重定向，不下载 GitHub Release。任一目标失败：在**原 workflow run** 只重跑失败的发布 job。不要 re-run all、删除 tag 或覆盖旧 asset。Artifact 已过期时停止；只能人工从已留存、可复验的原签名字节恢复，不能重建后冒充同批。

## 官方桶与权限（须维护者另行授权）

- [独立写者配置](../../backend/scripts/releases/wrangler.jsonc) 只有一个 `RELEASES` 绑定，目标为**私有发行专桶** `jellit-releases`。不绑定 `JELLIT_OBJECTS`、数据库或账号；不开 `r2.dev`，不授 CI 账号级 Cloudflare token、R2 S3 密钥、Worker 部署或删桶权限。现有 reader 只从其独立的 `RELEASES` 路径读取同一个桶。
- 维护者单独配置受控 HTTPS writer 入口（与官网分开；配置默认关闭 workers.dev 和 preview URL），授 writer 桶内读取、列举、条件创建/写入及删除**发行对象**的能力。CI 的 `jellit-official-release` environment 只配置变量 `JELLIT_PUBLISH_ORIGIN` 和 secret `JELLIT_PUBLISH_TOKEN`，对应 writer secret `PUBLISH_TOKEN`。撤回用不同的 `WITHDRAW_TOKEN`，只供维护者，不发给 Actions。固定 writer 域、保护版本 tag 与环境规则，只允许受审代码获得这些权限。
- 仅 GitHub 发布 job 使用短期 `GITHUB_TOKEN` 的 `contents: write`。Android 签名凭据继续只供构建，不传给两个发布 job。两组凭据不可互换。
- 选择 [Workers R2 binding](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/) 是因为 reader 校验 `R2Object.checksums.sha256`；自定义 metadata、S3 ETag 或 GitHub digest 字段都不能替代原生全包 SHA-256。正式启用前必须使用隔离的真实 Cloudflare 入口，确认上传大小限制允许整包、原生 checksum 可回读、条件冲突不改索引、reader 正确返回整包。此处没有配路由、开桶或发布。

## 轮转、故障恢复与撤回

1. `POST /begin` 为版本不可变地创建 `publisher/vX.Y.Z.json`：记录实际摘要、发行序号（已核对的 versionCode）及读取到的前一代数/ETag。保留小回执，不保留第三版 payload。一个 CI concurrency group 用 `queue: max` 串行执行，避免只保留一个待运行 job；队列有上限，构建完成也可能乱序。过期的序号不改当前渠道；不能把 GitHub `latest` 或 tag 字典序当作发行顺序。
2. 对两件 `files/vX.Y.Z/app-release.*` 分别使用 R2 原生 SHA-256 和 create-only 条件上传。单件、单 PUT；不创建 multipart upload。每件 HEAD 核对原生摘要和大小。上传中断只产生私有候选，reader 没有索引引用。重新发送原 batch 时复用已校验对象；相同版本内容不同则冲突。
3. `POST /vX.Y.Z/commit` 重读当前代数、ETag 与两件对象，再用 R2 `onlyIf` 整体替换 `channels.json`。首版 `stable=null`，之后旧 preview → stable，新版 → preview。写入成功但丢回包时，原 batch 的 `begin` 查出**同一代、同一回执**已提交，跳过轮转，继续 clean。索引或回执不得手工覆盖/删除，也不配置生命周期过期。
4. `POST /vX.Y.Z/clean/N` 只认当前提交代数与回执。只列 `files/`，不删当前两版、后来准备的候选或无法确认归属的对象；每次删除前重读索引 ETag。允许删除的版本有永久回执，原始前置代数已失效，以后不能复用该键。只看到 `channels committed` 不代表清理成功：须看到 `cleanup confirmed` 并核对库存；进程被中断后重新跑当前提交的发布 job。409 表示重读再核对，不能拿新 ETag 给原意图重新盖章。
5. 紧急撤回：维护者凭撤回权限先 `GET /state`，取得代数和带引号的 `etag`。`POST /withdraw` 提交 `{"generation":N,"version":"vX.Y.Z"}`，`If-Match` 原样传回。写者条件替换为 N+1，将该版 `files` 清空并保留发行序号水位。缺条件或过期返回 412；读回 `/state` 和公开清单确认。旧版实体可能仍在私有桶，下轮退出两槽再回收；旧 URL 此时即应 404。撤回不影响公开 GitHub 归档。不要原样回灌旧索引或历史桶快照。

首迁用公开 `v0.2.0/+5`、`v0.3.0/+6` 的原 APK/AAB，与各 tag 的 pubspec 和归档校验值核对，按此顺序通过同一个 writer 导入；不要重跑历史签名构建。迁移前确认是空的专桶，无其他写者；切换 CDN/官网和 reader 是独立的授权步骤。

## 本地复验

在 `backend/` 安装锁定依赖（Node 24）。`npm test -- scripts/releases/publisher.test.mjs` 启动隔离 workerd/Miniflare；只绑定临时发行 R2，无外网、业务配置或凭据。`python3 -B scripts/releases/workflow_test.py` 用 PyYAML 检查工作流依赖图，并演练 GitHub 上传中断后的不可变资产对账；它不发 GitHub 请求。

可选真实包路径：准备含 `v0.1.5/`、`v0.2.0/`、`v0.3.0/` 的目录，每个子目录内放原 GitHub Release 的两个文件。checkout 须包含三个历史 tag；准备 JDK 17、Python 3.11+、Android build-tools 36.0.0（`aapt`/`apksigner` 在 PATH）及 `bundletool-all-1.18.3.jar`。设置 `JELLIT_SIGNED_SAMPLES`、`BUNDLETOOL_JAR` 的绝对路径，再运行同一 `npm test`。测试执行真实验签、runner HTTP、R2 HEAD 与逐字节 GET，并验证最终只有 0.2.0/0.3.0 四个文件。为临时 R2 文件提供足够的 `TMPDIR` 空间。没有样包时此项明确 skip。

生产验收仍需：受保护 tag 的真实 Actions 两端独立失败/重试、Cloudflare 入口/权限/条件写、两版首迁、正式域与缓存撤回。模拟器的成功不能替代这些检查。
