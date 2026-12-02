# 旧 Node 数据服务（冻结只读）

状态：**冻结只读**。JellIt Edge 重基线后，新数据面是 Cloudflare Worker + 每用户 Durable Object（SQLite）+ D1 + R2；本目录的 Node/SQLite 服务不再接收新写入，`.github/workflows/deploy-backend.yml` 不构建、不启动、也不部署它。

生产数据库与 Docker 卷**保留**。本任务不删除任何生产数据、卷或备份；删除只能由仓库维护者在明确授权后执行。

## 为什么保留

- 旧环境的用户数据仍在生产卷里，保留作为回滚与查阅依据。
- 新环境从空白数据开始，不迁移旧 JellIt 数据、不映射旧账号。
- 旧服务的唯一剩余用途是**一次性配置回填**：把旧 `system_config` 里的运行配置导入 D1 `admin_config`。它必须在旧服务关停前完成。

## 唯一允许的例外：配置回填

端点：`POST /admin/api/config/backfill`（实现见 `backend/src/routes/admin.ts` + `backend/src/lib/legacy-config.ts`）。它只接受 `llm` / `alerts` / `agent_docs` 三个 key，支持 `dry_run`，按值比较幂等。

退役顺序（不要颠倒）：

1. **先回填。** 部署含回填端点的 Worker，用管理员会话执行 `dry_run` 预演，再正式写入。命令见 `docs/HANDOVER.md` §6.1。
2. **核对 `admin_config`。** 检查 `/admin/api/meta` 的 `configBackfill`：`needs_backfill` 为 `false`，`missing_keys` 为空；`imported` / `skipped` / `missing` 的响应符合预期。`missing` 非空表示旧库也没有该 key，需要人工在 admin 面板重填。
3. **再退役服务。** 停止并下线旧 Node 服务（生产数据与卷保留），随后删除 `JNIFY_DATA_URL` / `JNIFY_DATA_KEY` Worker secrets。

回填端点未配置 `JNIFY_DATA_*` 时返回 503，这是预期行为；请求路径（`/v1`、`/api`、`/admin` 的其余端点）不读旧库。

## 切流之后

切流完成、`admin_config` 核对无误后，回填例外本身也可以删除：

- 删除 `POST /admin/api/config/backfill`、`backend/src/lib/legacy-config.ts` 与 `backend/src/db/`；
- 删除 `JNIFY_DATA_URL` / `JNIFY_DATA_KEY` secrets；
- `data/` 目录转为纯历史归档，不再随任何流水线运行。

在此之前，任何新功能都不得向 `data/` 增加写路径，也不得让请求路径依赖它。
