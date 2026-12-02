-- Task 7：账号删除 capability 回执。
-- sub_hash（CausallyID sub 的 sha256）就是 capability，也是主键；表里没有正文、账号名、标题或事项内容。
-- 回执在任何清理之前写入，deleted_subs 与 DO/R2 数据删除后仍保留；GET /v1/behavior/deletion/<sub_hash>
-- 只读这张表，不要求已经失效的访问令牌。
CREATE TABLE IF NOT EXISTS deletion_receipts (
  sub_hash TEXT PRIMARY KEY,
  deleted_at INTEGER NOT NULL,
  kind TEXT NOT NULL,
  version INTEGER NOT NULL,
  -- scheduled：回执已写、清理未确认；complete：清理成功。失败保持 scheduled。
  state TEXT NOT NULL DEFAULT 'scheduled'
);
