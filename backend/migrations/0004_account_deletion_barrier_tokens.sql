-- Task 5 复审：并发删除不能互相清除屏障。
-- 每次 begin 生成一个 token；finish/mark-failed 只在 token 匹配时生效。
-- 0003 已存在时补列；已有行补一个随机 token，下一次 begin 会覆盖。
ALTER TABLE account_deletion_barriers ADD COLUMN token TEXT NOT NULL DEFAULT '';

UPDATE account_deletion_barriers
SET token = lower(hex(randomblob(16)))
WHERE token = '';
