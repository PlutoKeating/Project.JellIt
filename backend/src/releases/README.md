# JellIt 官方发行读取合同 v1（本地候选）

现有 Worker 的 `/api/releases/` 只读私有 `RELEASES`。无绑定或清单不可用时返回 503，不读取业务桶、D1、GitHub 或 npm。受保护写路由与读路由在同一个 `jellit-api`，见[发行手册](../../../docs/devops/official-android.md)。本候选未创建线上资源或改变已连接分支。

| 请求（官网同源） | 语义 |
|---|---|
| `GET /api/releases/channels` | 读取 [JSON Schema](channels.schema.json) 对应的私有完整索引，但公开响应只投影 `purpose=install` 的 APK。空槽为 `null`。索引引用的 APK 不存在、大小或存储层 SHA-256 不匹配，整份清单返回 503 `no-store`；AAB 归档故障不阻塞 APK 清单。 |
| `GET /api/releases/files/{version}/{name}` | 只对当前两槽的 `purpose=install` 文件读取 `files/{version}/{name}`；同名不跨版本。列入私有索引的 AAB 返回 403 明确说明只供 Play 上传，不读取对象字节。未列入、已撤回或已删除 → 404；APK 校验不符 → 503。 |
| `HEAD`、单段 `Range`、`If-None-Match` | 先查同一索引和对象元数据。完整下载 200、分段 206、无效范围 416、匹配 ETag 304。文件及清单响应都用 `Cache-Control: private, no-store`；不访问 CDN 缓存 API。 |

`channels.json` 与公开清单共用 [v1 结构](contract.ts)；[夹具](../../test/fixtures/release-channels.json) 为可重放的虚拟字节，不能当成历史签名包。`schemaVersion` 为接口版本；`generation` 为发布者整体切换索引的代数。按发行顺序写入 stable=次新、preview=最新，不能依 tag 排序。两槽非空时版本须不同，stable.sequence 小于 preview.sequence；首发只填 preview。撤回包时把该文件从索引移除，整版撤回可将槽置空。

两种文件均为 Android universal。`app-release.apk` 用于 `install`，`app-release.aab` 用于 `store`（归档/Play 上传），每版每种用途最多一个。私有 `channels.json` 与 R2 历史对象仍完整保留二者；公开清单和直接下载只暴露 APK。两者签名内嵌，`signature: embedded` 不代表 Worker 已验证签名：信任边界是私有发行索引的写者。后续发布者必须先检验实际字节、包名/版本及固定发布证书，上传时提供 R2 **原生 SHA-256**（非自定义 metadata），校验后才提交索引。下载端校验 APK 在 R2 保存的大小和 SHA-256 后流式发送；不会在请求时重签名或将 APK 读入内存。

写者须按发布意图指定的前置代数及索引 ETag 条件提交（首次仅当对象不存在时创建），拒绝已过期意图；条件失败后不能用新 ETag 重放旧意图。读取端只看当前对象，无可信历史，无法检测特权写者覆盖回旧的合法索引。并发、重试及拒旧保证由 publisher 单独验收。

R2 读取抛错（含取得文件流之前）会终止本次请求，返回不含内部详情的 503 和 `no-store`，不把异常当作缺包或尝试其他来源。响应开始后若流中断，只能视作下载失败，不能再修改 HTTP 状态码。

例如主按钮初始请求 stable/install，显示稳定版与实际版本；只有完整有效的索引未列 stable APK（含空槽或已撤回）时才改给 preview/install，并在链接前说明原因。索引列入的 APK 校验失败或暂时消失时，页面提示无法读取，不显示任何安装链接。AAB 不进入官网选择，也没有公共下载链接；它只保留在私有 R2 与 GitHub Release 归档供 Play 上传。选择预览不会退回稳定版。精确 URL 从不补位。选择后索引轮转，旧链接可以 404；在同一下载页点击「刷新渠道」即可重新读取，无需重载页面。

## 无凭据复验

使用 Node 24、两个目录各自 lockfile（分别 `npm ci`）。从仓库根运行：

```sh
(cd backend && npm test -- test/releases.test.mjs && npm run typecheck)
(cd website && npm test && npm run lint && npm run build:pages)
```

可选真实浏览器：在测试机准备 Playwright 和匹配的 Chromium，将 `PLAYWRIGHT_MODULE` 指向其 `index.mjs` 的绝对路径；在完成 Pages 构建后运行 `(cd backend && node test/release-browser.mjs)`，另设 `RELEASE_SCREENSHOT` 可保存移动视口截图。用构建后的静态页和真实 loopback Worker 跑默认、自选、缺包补位三次点击，核对下载的原字节摘要。浏览器和 Worker 均拒绝并记录所有外网请求。

工作进程测试只绑定内存生命周期的 `RELEASES`，不加载 Wrangler 配置或业务数据库。A/B → B/C 在同一真实 R2 中替换清单，故意留着 A 的字节以证明旧 URL、HEAD、条件与 Range 都被挡住。它不证明三版轮转后的物理清理或线上缓存淘汰。

## 上线门（此候选未执行）

1. 审查同一 API 的受保护发布路由与独立撤回权限；按发行手册在受控入口验证原签名包、原生摘要、GitHub/R2 独立重试及对象清理。
2. 经授权给既有 API 配置独立私有桶与正式域窄路由，在隔离入口确认数据、完整/分段下载与缓存策略；清理遗留缓存。缺少 Worker 路由时 Pages SPA 回退可能返回 HTML，下载页会报错，不会向外寻找镜像。
3. API 与发行内容实测可用后，再切换对应 Pages 构建（须能读取仓库内共享的 `backend/src/releases/contract.ts`）。不把推送后台 `main` 与 Pages 发布假定成一个原子操作。尚未验收生产 R2、生产 CDN、签名包经 R2 回读或真机安装升级。
