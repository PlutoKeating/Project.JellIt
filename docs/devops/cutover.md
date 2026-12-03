# 客户端正式地址切换（待批准）

现有 `site.json.publicSiteUrl` 与 Flutter 编译期 `prodBackendBaseUrl` 均保持 `https://jnify.plutokeating.beer`。新域已作为 Pages 目标；能打开首页不能证明 API 可用。先按[统一验收清单](product-final-acceptance.md#正式配置与启用顺序待执行)核对控制面、数据连续性、旧客户端兼容和各阶段。旧版安装包仍访问旧域；未安排同一权威写者及回滚路径时不得切换。不要把旧域临时加入新 Worker 的白名单。

在目标域核实 `/health` JSON、发行下载、同源 `/v1/items`、真实登录回调和写回执、委托与 claim；确认删除回调、唯一消费者及 READY，核对两个 Pages 深链。管理员不占用该域任何路径：先批准独立受控入口，确认其归属、允许的 Host、访问策略和预定烟测身份，将其精确 HTTPS origin 设为受控 GitHub 仓库变量 `JELLIT_ADMIN_ORIGIN`。未提供时切换后的管理烟测失败，不向 Pages 提交凭据；不为通过烟测开放 `/admin*`。

通过以上条件并获授权后，才在干净候选根目录执行下面的**本地源文件修改**。它只改两处默认值，不发布；`publicSiteUrl` 在 Flutter 随 `prodBackendBaseUrl` 自动变化。不要给现有正式包塞 `.env`，也不要借 `BACKEND_BASE_URL` 跳过此步骤。

```sh
python3 - <<'PY'
import json
from pathlib import Path

site = Path('site.json')
app = Path('frontend/lib/core/config/app_config.dart')
data = json.loads(site.read_text())
old, new = 'https://jnify.plutokeating.beer', 'https://jellit.plutokeating.beer'
source = app.read_text()
line = f"static const prodBackendBaseUrl = '{old}';"
if (data['publicSiteUrl'], data['targetSiteUrl']) != (old, new) or source.count(line) != 1:
    raise SystemExit('地址与预期基线不同，停止切换')
data['publicSiteUrl'] = new
app.write_text(source.replace(line, line.replace(old, new)))
site.write_text(json.dumps(data, indent=2) + '\n')
PY
git diff -- site.json frontend/lib/core/config/app_config.dart
```

复核差异、运行 Flutter 的 `test/app_config_test.dart` 与统一验收，单独提交两处地址。API 和 Pages 仅通过各自批准的 Git Builds 使用受审 SHA，Pages 不做 Direct Upload。核对实际 Pages bundle 和页脚，再按原签名/tag 流程发布下一版 Flutter；已安装包不会随 Pages 更新。不要变更天地图固定 Referer、OIDC 登记或 RISC 回调来替代地址切换。回退需先确认旧入口仍指向正确数据及唯一写者，再恢复上一版地址与 Pages 构建；不得回灌旧库或假定已安装包能被远程改址。
