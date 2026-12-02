-- Task 5 review：usage_log.event_id 的去重范围改为账号内。
-- 0001 的全局唯一索引会让 A 的事件 id 阻止 B 记同一条（例如客户端按设备生成的事件 id），
-- 也会把不同账号的同一事件误判成重复。这里只改索引，不改已应用的 0001 表定义。
-- event_id 仍允许 NULL；调用方写入前必须校验它是 UUID 或十六进制 hash。
DROP INDEX IF EXISTS usage_log_event;

CREATE UNIQUE INDEX IF NOT EXISTS usage_log_event
  ON usage_log (sub_hash, event_id)
  WHERE event_id IS NOT NULL;

-- admin_config.updated_at 在 0001 声明为 INTEGER，但旧代码写过 ISO 字符串。
-- 统一成毫秒整数；解析不了的文本保持原样，交给管理员排查。
UPDATE admin_config
SET updated_at = CAST(strftime('%s', updated_at) AS INTEGER) * 1000
WHERE typeof(updated_at) = 'text'
  AND strftime('%s', updated_at) IS NOT NULL;
