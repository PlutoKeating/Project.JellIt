# JellIt 跨产品契约

本目录是 JellIt 侧冻结的公开字段：

- `jellit.behavior.v1.json`：JellIt → GleanIt 行为结果流。事件/快照/墓碑字段；正文默认不出现。
- `jellit.action.v1.json`：SayIt → JellIt 行动托付与回执。稳定来源 ID、修订、幂等键与回执投影。

## 状态词表（action v1）

- `parked`：JellIt 已接受托付，但还没有被真实机会窗口推进；不是“失败”，也不是“已完成”。
- `cancelled`：来源取消/删除或用户明确取消，停止未来窗口；不是 `deferred`。
- `deferred`：用户在某次机会窗口选择“晚点”（`later`）。它是**决定/事件**，不是持久行动状态；JellIt 仍以 `parked`（外加节奏/冷却）等待下一窗口，消费方不得把一次 defer 当成独立终态或新事项。
- `done` / `abandoned`：JellIt 的终态决定，不因来源修订复活。
- `muted`：用户“别再提”，保留事项但不主动触达；不是删除。
- `deleted`：墓碑/隐私删除；只保留稳定来源 ID 与时间，不保留标题/正文/理由/评论。

行为事件与行动回执分别用 `state`/`status` 表达，不把 `deferred` 写进回执的终态集合。
