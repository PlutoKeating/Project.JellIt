-- Task 1：账号删除的持久标记与待执行任务。
-- deleted_subs 只存 sub 的 sha256，是后续认证请求 410 的唯一来源。
-- pending_deletions 暂时保留原始 sub（Task 2 用 idFromName(sub) 定位 DO）与事件 jti；
-- Task 8 消费者执行完 DO/D1/R2 清理后删除整行。重放同一条删除事件会重建 pending 行，
-- 但 deleted_subs 墓碑仍在，访问继续被 410 阻断，因此重建是安全的。
-- sub 保持 NOT NULL：行只在清理完成后删除，不靠把 sub 置空来表达完成。
CREATE TABLE IF NOT EXISTS deleted_subs (
  sub_hash TEXT PRIMARY KEY,
  deleted_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS pending_deletions (
  sub_hash TEXT PRIMARY KEY,
  sub TEXT NOT NULL,
  jti TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL,
  completed_at INTEGER,
  last_error TEXT
);
