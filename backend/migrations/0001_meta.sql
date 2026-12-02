-- Task 3：D1 跨用户索引与管理元数据。
-- 只存账号、设备、到期窗口、对象索引、用量与管理配置，不存标题、正文、原因或 payload。
-- 所有用户维度都用 sub_hash（CausallyID sub 的 sha256），表里没有原始 sub 列。
-- deleted_subs / pending_deletions 由 0000_account_deletion.sql 创建，这里只消费，不重建；
-- 这里只给 pending_deletions 补一个按状态与创建时间的索引，供删除积压查询使用。

CREATE INDEX IF NOT EXISTS pending_deletions_state ON pending_deletions (state, created_at);

CREATE TABLE IF NOT EXISTS accounts (
  sub_hash TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'deleted')),
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS devices (
  sub_hash TEXT NOT NULL,
  device_id TEXT NOT NULL,
  platform TEXT NOT NULL,
  push_token TEXT,
  last_seen INTEGER NOT NULL,
  PRIMARY KEY (sub_hash, device_id)
);

CREATE INDEX IF NOT EXISTS devices_sub ON devices (sub_hash, last_seen);

CREATE TABLE IF NOT EXISTS due_windows (
  sub_hash TEXT NOT NULL,
  item_id TEXT NOT NULL,
  window_id TEXT NOT NULL,
  start_at INTEGER NOT NULL,
  end_at INTEGER NOT NULL,
  state TEXT NOT NULL,
  PRIMARY KEY (sub_hash, window_id)
);

CREATE INDEX IF NOT EXISTS due_windows_due ON due_windows (start_at);

CREATE TABLE IF NOT EXISTS object_index (
  sub_hash TEXT NOT NULL,
  object_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  deleted_at INTEGER,
  PRIMARY KEY (sub_hash, object_key)
);

CREATE INDEX IF NOT EXISTS object_index_sub ON object_index (sub_hash, created_at);

CREATE TABLE IF NOT EXISTS usage_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sub_hash TEXT NOT NULL,
  -- 可选的 outbox/事件 id：Task 5 起写入方必须用它去重（同一事件只记一次用量）。
  event_id TEXT,
  kind TEXT NOT NULL,
  quantity INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS usage_log_sub ON usage_log (sub_hash, created_at);

-- 事件 id 唯一（允许多行为 NULL）；重放同一 outbox 事件不会重复计费。
CREATE UNIQUE INDEX IF NOT EXISTS usage_log_event ON usage_log (event_id) WHERE event_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS admin_config (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL
);
