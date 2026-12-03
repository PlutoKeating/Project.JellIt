# 发布流程（RELEASE）

> 适用：JellIt（旧名 J-nify；工程标识保持 `jnify`）前端 APP（Android APK/AAB + iOS 归档）。后端发布另见 [Workers Builds 接入与验收](jellit-api-builds.md)。

## 版本规范（唯一来源）

- **唯一版本来源**：`frontend/pubspec.yaml` 的 `version`（如 `0.1.0+1`；`+1` 为 Android build number）。
- 发布 tag = `v` + 去 build number：`0.1.0+1` → `v0.1.0`。
- 流水线第一步校验 tag 与 pubspec version 一致，**不一致即失败**。
- **About us 版本显示**：前端用 `package_info_plus` 从已安装包运行时读取 `version+buildNumber`，升版**只需改 pubspec**，无需手动同步显示；`AppConfig.appVersion` 仅作读取失败时的回退默认。

## 原生登录回跳：打 tag 前的人工发布门

在专用测试设备上安装同一候选提交的 Android 签名 APK 和 iOS 可安装签名包，使用获准的测试账号。保留已发布客户端及其数据。`jellit-app` 的授权回调为 `xyz.causally.jellit://auth`；以下两端均须从 App 发起真实授权：

| 平台 | 操作与通过条件 |
| --- | --- |
| Android（API 31 或以上） | 冷启动 → 点「登录」→ 在 Custom Tab 完成授权。无需手动切回，原 JellIt 任务应自动回前台并显示「现在」页；从最近任务返回仍是已登录首页，无第二个登录任务。 |
| iOS | 冷启动 → 点「登录」→ 在系统认证窗口完成授权。窗口应自动关闭，原 App 显示「现在」页；切至后台再回来仍是已登录首页。无签名的 xcarchive 不能代替这一步。 |

两端都要用「我的」页确认已加载该测试账号的后端资料，再退出，确认回到 App 登录页；本机登出不会结束浏览器会话。重新点登录并取消，确认未登录、可以重试。记录候选提交、构建号、设备/系统版本及各步结果，不保存完整回调 URL、授权码或令牌。任一端失败或未测，不打发布 tag；单测、清单解析、手动打开 scheme 或 CI 安装启动均不能证明浏览器回跳成功。

**Android 排障**：`MainActivity` 的 `android:taskAffinity=""` 从 Flutter 脚手架提交 `20cb2cc` 起就存在；当前主清单只有启动入口，未声明 `SEND`/`SEND_MULTIPLE` 分享接收，OAuth 回调由 AppAuth 的 `RedirectUriReceiverActivity` 接收。空值使主 Activity 没有任务亲和性；删除后会继承应用默认值，可能改变外部启动时任务栈的归属与隔离。`flutter_appauth` 12.1.0 的 README 将此列为「接收器被调用但 App 未回前台」的可能原因。保留现值；若真机复现，先区分 URI 未匹配、接收器已启动但未返回原任务、换令牌失败，再单独评估任务栈与安全影响。

## 触发

```bash
# 1) 确认 pubspec version 已提交
# 2) 打 tag 推送
git tag v0.1.0 && git push origin v0.1.0
```

运行时：`validate` 后 `android` 和 `ios` 并行。`android` 签名、逐包核对、上传一个不可变 artifact；`release`（GitHub）与 `official`（发行 R2）各按同一个 artifact ID 下载，互不等待。iOS 归档仅留作 CI artifact。R2 接入、撤回与复验见[双目标发行手册](official-android.md)。正式 R2 两槽已首迁，受保护 GitHub environment/origin/publish secret 已配置并与 Worker 同步；首迁后尚无新 tag 的真实双 job run，**自动双发布仍未验收**。

## 产物与 Release 资产

| 产物 | 用途 | Release 资产名 |
| --- | --- | --- |
| `app-release.apk` | Android 直接安装（**release keystore 签名**，v0.1.2 起；可覆盖更新） | `app-release.apk` |
| `app-release.aab` | Google Play 上架（**release keystore 签名**） | `app-release.aab` |
| `Runner.xcarchive` | iOS 归档（CI 运行内 Artifacts，**不挂 Release**；需 Apple 签名后分发） | — |

> Artifact 内固定为 `app-release.apk`、`app-release.aab`、`release.json`；两个发布 job 均下载到 `android/`。只在构建 job 内解析 Flutter 输出目录。
> GitHub Release 与私有 R2 保留 APK/AAB；官方公开清单和官网直接安装只返回 APK。AAB 仅作归档与 Play 上传，公共直链返回明确的 403，详见双目标发行手册。

## 已踩的坑（记录，防重踩）

1. **upload-artifact@v4 剥离共同根目录**：`frontend/build/app/outputs/...` 上传后内容变 `flutter-apk/...` 与 `bundle/release/...`（V4 行为）。**解法**：以真实产物结构写 `files:`；拿捏不定时先下载 artifact zip 验结构。
2. **构建在 `frontend/` 子目录**：upload 路径与 release 挂载路径均需 `frontend/` 前缀（repo 根相对），此前漏前缀导致「构建成功但 Release 空」。
3. **`flutter build ipa --no-codesign` 不产 ipa**：只产 `Runner.xcarchive`。iOS 安装包必须 Apple 签名（后续接入）；Release 现挂 Android 产物。
4. **release 作业依赖**：`needs: [android]`（iOS 独立 job），保证 MVP 安装包发布不被签名类问题阻塞。
5. **tag 固定**：tag 指向的 workflow 是快照。已发行版本禁止重切；修复构建发新 tag 和更高 versionCode。
6. **不要打断构建**：勿在 `flutter build`/gradle 运行中 kill 守护进程（会 assembleRelease 失败）；`/tmp FileAlreadyExistsException` 为良性告警；首次 release 构建较慢（R8）。
7. **发布前确认 GH Secrets**：签名四项（见坑 10）与 `OPENWEATHER_API_KEY`。（2026-10-07 前还需 `SUPABASE_URL` / `SUPABASE_ANON_KEY`，缺失会让 release 包登录必坏；换成 CausallyID 账号后已不再需要。）
8. **历史：邮件 App Link**。旧版邮件确认/重置链接依赖官网 `assetlinks.json` 与 release 签名证书指纹匹配。当前原生授权回调不依赖网站验证资产，无需为此次变更修改或部署官网。见[邮件回调说明](email-callback.md)。
9. **`.env` 缺失导致启动黑屏（v0.1.1 修复）**：`main()` 里 `AppConfig.load()` → `dotenv.load('.env')` 默认 `isOptional: false`，而 release APK 无 `.env` 资产（pubspec 未声明 assets、`.env` 在 .gitignore）→ `load()` 抛 `FileNotFoundError` → `runApp` 未执行 → **完全黑屏**。修复：`dotenv.load(fileName: '.env', isOptional: true)` 静默回退到编译期默认值（`String.fromEnvironment` + 内置 prod Base URL）。回归测试：`frontend/test/app_config_test.dart`。
9. **release 缺 `INTERNET` 权限致注册 DNS 失败（v0.1.2 修复）**：Flutter 默认模板只在 debug/profile manifest 声明 `INTERNET`，release 只合入 `src/main/AndroidManifest.xml` → release APK 无网络权限，任何网络请求（含 DNS 解析）立即失败（`Failed host lookup, errno=7`），与 WiFi/流量卡/代理无关、瞬间报错。修复=主清单声明 `<uses-permission android:name="android.permission.INTERNET"/>`；验证 `aapt dump permissions <apk>`。
10. **release 必须固定签名 keystore（v0.1.2 修复）**：release 用 `signingConfigs.getByName("debug")` 时，CI 每次全新 runner 生成**不同** debug keystore → 相邻版本签名不一致 → Android 拒绝覆盖安装（提示"版本有问题无法更新"）。修复=固定 release keystore（secrets `ANDROID_KEYSTORE_BASE64/PASSWORD/ALIAS/KEY_PASSWORD`；`build.gradle.kts` 读环境变量，未配置回退 debug 保本地构建）。⚠️ 首次换签名版本需用户**卸载重装一次**，之后签名固定可覆盖更新。
11. **GitHub Actions：`runner` 上下文不可用于 job 级 `env`（v0.1.2 踩坑）**：`jobs.<id>.env` 中写 `${{ runner.temp }}/...` 会致 workflow 解析失败（run 0s 失败、打 tag 不触发任何 run）。job 级 `env` 改用 `${{ github.workspace }}`（`runner` 仅 step 级可用）。改 workflow 后须重切 tag（见坑 5）。

## ⚠️ 版本号规则（versionCode 必须单调递增，防覆盖更新被拒）

- Flutter 用 `pubspec.yaml` 的 `version: <name>+<N>`：`<name>`=versionName，`+<N>`=Android **versionCode**（也=iOS `CFBundleVersion`）。
- **`+<N>` 必须随每次发版严格递增，且大于历史最大值**。Android 以此判定升级/降级：新包 `versionCode` 小于已装版本会返回 `INSTALL_FAILED_VERSION_DOWNGRADE`（安装时提示"即将安装的版本比已安装的版本落后"）。
- 历史已发布 versionCode：`v0.1.0=1`、`v0.1.1=2`、`v0.1.2=3`、`v0.1.3=1`、`v0.1.4=1`、`v0.1.5=4`、`v0.2.0=5`、`v0.3.0=6`。⚠️ v0.1.3/v0.1.4 曾误用 `+1` 导致覆盖安装被拒（背景见上）；当前最大 versionCode=6，**新版本必须 > `+6`**。
- 发版动作：改 `pubspec.yaml`（及 `lib/core/config/app_config.dart` 的 `appVersion` 回退值）→ commit → 打 `v<name>` tag → push tag（CI 校验 tag=pubspec 版本后构建并发布）。

## 当前签名状态（✅ 已接入固定 release 签名，v0.1.2 起）

> 当前最新版本：**v0.3.0**（已发布，2026-08-29；自 v0.1.2 起均为固定 release keystore 签名，可覆盖安装更新）。（旧 App Link 校验指纹 `website/public/.well-known/assetlinks.json` 取自该固定 release 证书：`9d9018a5…369d6b3`；App 已不再用 App Link。）
> GitHub Release 资产已于 2026-08-30 复核：`app-release.apk` 与 `app-release.aab` 均存在；Release 页为 `https://github.com/PlutoKeating/Project.JellIt/releases/tag/v0.3.0`。
> 构建提示：**flutter_local_notifications v17+ 要求启用 core library desugaring**（`build.gradle.kts` 已配置 `isCoreLibraryDesugaringEnabled` + `desugar_jdk_libs:2.1.4`），改动 Android 构建配置后需重切 tag 重发。

- Android：**固定 release keystore 签名**（secrets：`ANDROID_KEYSTORE_BASE64` / `ANDROID_KEYSTORE_PASSWORD` / `ANDROID_KEY_ALIAS` / `ANDROID_KEY_PASSWORD`）。**从 v0.1.2 起所有版本签名一致，可覆盖安装更新**；⚠️ 但因 v0.1.0/v0.1.1 为 debug 签名（每次 CI runner 各不相同），**从旧版升级到首个签名版（v0.1.2）仍需卸载重装一次**。
- iOS：无签名，不可装真机；需 Apple Developer 证书/公证（接入步骤见下）。

> keystore 与口令**不入库**：keystore/口令仅存 GH Secrets + 本机 `~/.android/jnify-release.jks`（`jnify-ks-pass.txt`）。**请务必备份**——丢失将无法再对已发布版本做覆盖更新（只能换新签名，用户需重装）。

## 签名接入（Android 已完成；iOS 待接）

### Android（✅ 已完成，v0.1.2 起生效）
1. 本机生成：`keytool -genkey -v -keystore ~/.android/jnify-release.jks -alias jnify -keyalg RSA -keysize 2048 -validity 10000`（keystore 与口令**不入库**，本机 `~/.android/jnify-ks-pass.txt`）。
2. GH Secrets 已设：`ANDROID_KEYSTORE_BASE64` / `ANDROID_KEYSTORE_PASSWORD` / `ANDROID_KEY_ALIAS` / `ANDROID_KEY_PASSWORD`。
3. `frontend/android/app/build.gradle.kts` release 读环境变量签名（未配置时回退 debug，保证本地构建）；`release-frontend.yml` android job 解 keystore + 注入签名 env。
4. 台账已更新，本文档签名状态改为「已接入」。

> ⚠️ **备份 keystore**：`~/.android/jnify-release.jks` + `jnify-ks-pass.txt` 是长期签名资产。请备份到安全处；丢失将无法对已发布版本做覆盖更新，只能换新签名（老用户需重装）。

### iOS
1. Apple Developer 建 App ID/证书（Distribution）/描述文件。
2. Secrets：`IOS_CERT_BASE64` / `IOS_CERT_PASSWORD` / `IOS_PROFILE_BASE64`。
3. ios job 改为 `flutter build ipa`（去 `--no-codesign`）+ `fastlane match`/`xcodebuild -exportArchive` 签名。
4. 更新台账与本文档。

## 回滚

- GitHub Release 为不可变快照。官方撤回只改发行索引；修复后使用新 tag 和更高 versionCode，不删 tag、历史 Release 或业务对象。
- 客户端回退：Release 页安装旧版。后端回滚按独立发布门处理，不恢复旧 Action。

## 相关文档

- CI：`.github/workflows/ci.yml`；后端部署：[Workers Builds](jellit-api-builds.md)
- 密钥台账：`docs/devops/SECRETS_REGISTRY.md`；告警 SMTP：`docs/devops/smtp.md`；数据服务：`data/README.md`
