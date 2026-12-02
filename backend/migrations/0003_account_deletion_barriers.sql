-- Task 5 复审：用户主动删除数据时，先落一个 D1 屏障再动 R2。
-- 附件上传必须先检查本表；存在任何行（deleting 或 failed）都拒绝新对象。
-- 成功清理后删除本行；失败时保留本行并写 last_error，让重试继续被阻断，
-- 由下一次 DELETE /v1/me/data 重新开始并清除。
CREATE TABLE IF NOT EXISTS account_deletion_barriers (
  sub_hash TEXT PRIMARY KEY,
  state TEXT NOT NULL DEFAULT 'deleting' CHECK (state IN ('deleting', 'failed')),
  started_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_error TEXT
);

CREATE INDEX IF NOT EXISTS account_deletion_barriers_state
  ON account_deletion_barriers (state, updated_at);
