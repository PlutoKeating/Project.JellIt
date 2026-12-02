// 每用户 Durable Object 的 SQLite schema。
// 所有领域状态都在这里；跨用户的账号/设备/对象索引在 D1（Task 3），不在这里。
// 表名与计划一致：items、item_steps、windows、nudges、nudge_options、decisions、feedback、
// guardrails、rhythm、signals、context_snapshots、agent_memories、agent_action_logs、
// agent_call_logs、source_links、behavior_events、behavior_aggregates、behavior_cursors、
// outbox、meta；deletion_receipts 仅为已存在 DO 保留的废弃表（Task 7 起删除 capability 在 D1）。
import type { SqlDb } from './tx';

export const SCHEMA_VERSION = 1;
export const BEHAVIOR_SCHEMA_VERSION = 'jellit.behavior.v1';

export const TABLES = [
  'items',
  'item_steps',
  'windows',
  'nudges',
  'nudge_options',
  'decisions',
  'feedback',
  'guardrails',
  'rhythm',
  'signals',
  'context_snapshots',
  'agent_memories',
  'agent_action_logs',
  'agent_call_logs',
  'source_links',
  'behavior_events',
  'behavior_aggregates',
  'behavior_cursors',
  'deletion_receipts',
  'outbox',
  'meta',
] as const;

const STATEMENTS: string[] = [
  `CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS items (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    raw_text TEXT NOT NULL,
    source_type TEXT NOT NULL DEFAULT 'text',
    category TEXT NOT NULL DEFAULT 'life',
    status TEXT NOT NULL DEFAULT 'parked',
    due_at TEXT,
    importance INTEGER NOT NULL DEFAULT 1,
    urgency INTEGER NOT NULL DEFAULT 1,
    abandon_cost INTEGER NOT NULL DEFAULT 1,
    est_minutes INTEGER NOT NULL DEFAULT 5,
    constraints_json TEXT,
    behavior_source TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    closed_at TEXT,
    muted_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_items_status ON items (status, updated_at)`,

  `CREATE TABLE IF NOT EXISTS item_steps (
    id TEXT PRIMARY KEY,
    item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
    step_order INTEGER NOT NULL DEFAULT 0,
    title TEXT NOT NULL,
    est_minutes INTEGER NOT NULL DEFAULT 5,
    status TEXT NOT NULL DEFAULT 'pending',
    action_payload TEXT,
    created_at TEXT NOT NULL,
    done_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_item_steps_item ON item_steps (item_id, step_order)`,

  `CREATE TABLE IF NOT EXISTS windows (
    id TEXT PRIMARY KEY,
    item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
    context_id TEXT,
    start_at TEXT NOT NULL,
    end_at TEXT NOT NULL,
    fit_score REAL,
    reason_code TEXT NOT NULL,
    reason_text TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'served',
    created_at TEXT NOT NULL,
    expired_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_windows_item ON windows (item_id, created_at DESC)`,

  `CREATE TABLE IF NOT EXISTS nudges (
    id TEXT PRIMARY KEY,
    item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
    window_id TEXT REFERENCES windows(id) ON DELETE SET NULL,
    template_id TEXT,
    intensity INTEGER NOT NULL DEFAULT 1,
    channel TEXT NOT NULL DEFAULT 'push',
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'scheduled',
    scheduled_at TEXT,
    sent_at TEXT,
    opened_at TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_nudges_item ON nudges (item_id, created_at DESC)`,

  `CREATE TABLE IF NOT EXISTS nudge_options (
    id TEXT PRIMARY KEY,
    nudge_id TEXT NOT NULL REFERENCES nudges(id) ON DELETE CASCADE,
    option_code TEXT NOT NULL,
    label TEXT NOT NULL,
    action_type TEXT NOT NULL,
    action_payload TEXT,
    sort_order INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE INDEX IF NOT EXISTS idx_nudge_options_nudge ON nudge_options (nudge_id, sort_order)`,

  `CREATE TABLE IF NOT EXISTS decisions (
    id TEXT PRIMARY KEY,
    item_id TEXT REFERENCES items(id) ON DELETE SET NULL,
    nudge_id TEXT REFERENCES nudges(id) ON DELETE SET NULL,
    option_id TEXT REFERENCES nudge_options(id) ON DELETE SET NULL,
    decision TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    effect_metrics TEXT,
    decided_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_decisions_item ON decisions (item_id, decided_at DESC)`,

  `CREATE TABLE IF NOT EXISTS feedback (
    id TEXT PRIMARY KEY,
    decision_id TEXT REFERENCES decisions(id) ON DELETE SET NULL,
    feedback_type TEXT NOT NULL DEFAULT 'implicit',
    rating INTEGER,
    comment TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_feedback_decision ON feedback (decision_id, created_at DESC)`,

  `CREATE TABLE IF NOT EXISTS guardrails (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS rhythm (
    category TEXT PRIMARY KEY,
    due_offsets TEXT NOT NULL DEFAULT '[]',
    cooldown_hours INTEGER NOT NULL DEFAULT 72,
    agent_managed INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS signals (
    id TEXT PRIMARY KEY,
    source_id TEXT,
    signal_type TEXT NOT NULL,
    payload TEXT NOT NULL,
    confidence TEXT,
    occurred_at TEXT NOT NULL,
    ingested_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_signals_time ON signals (occurred_at DESC)`,

  `CREATE TABLE IF NOT EXISTS context_snapshots (
    id TEXT PRIMARY KEY,
    snapshot_key TEXT NOT NULL,
    context_features TEXT NOT NULL,
    availability_score TEXT,
    friction_score TEXT,
    computed_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_context_snapshots_time ON context_snapshots (computed_at DESC)`,

  `CREATE TABLE IF NOT EXISTS agent_memories (
    id TEXT PRIMARY KEY,
    key TEXT,
    memory_type TEXT NOT NULL DEFAULT 'fact',
    content TEXT NOT NULL,
    scope TEXT NOT NULL DEFAULT 'global',
    salience TEXT NOT NULL DEFAULT '{"level":1}',
    expires_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_agent_memories_key ON agent_memories (key) WHERE key IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_agent_memories_updated ON agent_memories (updated_at DESC)`,

  `CREATE TABLE IF NOT EXISTS agent_action_logs (
    id TEXT PRIMARY KEY,
    session_id TEXT,
    tool TEXT NOT NULL,
    args TEXT,
    before TEXT,
    after TEXT,
    status TEXT NOT NULL DEFAULT 'applied',
    created_at TEXT NOT NULL,
    reverted_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_agent_action_logs_created ON agent_action_logs (created_at DESC)`,

  `CREATE TABLE IF NOT EXISTS agent_call_logs (
    id TEXT PRIMARY KEY,
    session_id TEXT,
    provider TEXT,
    model TEXT,
    ok INTEGER NOT NULL DEFAULT 1,
    degraded INTEGER NOT NULL DEFAULT 0,
    latency_ms INTEGER,
    prompt_tokens INTEGER,
    completion_tokens INTEGER,
    total_tokens INTEGER,
    error TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_agent_call_logs_created ON agent_call_logs (created_at DESC)`,

  `CREATE TABLE IF NOT EXISTS source_links (
    id TEXT PRIMARY KEY,
    item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
    source_type TEXT NOT NULL,
    source_id TEXT NOT NULL,
    source_revision INTEGER,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_source_links_source ON source_links (source_type, source_id)`,
  `CREATE INDEX IF NOT EXISTS idx_source_links_item ON source_links (item_id)`,

  `CREATE TABLE IF NOT EXISTS behavior_events (
    cursor INTEGER PRIMARY KEY,
    event_id TEXT NOT NULL UNIQUE,
    aggregate_type TEXT NOT NULL,
    aggregate_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    authority TEXT NOT NULL,
    revision INTEGER NOT NULL,
    occurred_at TEXT NOT NULL,
    recorded_at TEXT NOT NULL,
    source TEXT,
    scope TEXT,
    payload TEXT,
    tombstone INTEGER NOT NULL DEFAULT 0,
    schema_version TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    result_json TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_behavior_events_aggregate ON behavior_events (aggregate_type, aggregate_id, cursor)`,
  `CREATE INDEX IF NOT EXISTS idx_behavior_events_occurred ON behavior_events (occurred_at)`,

  `CREATE TABLE IF NOT EXISTS behavior_aggregates (
    aggregate_type TEXT NOT NULL,
    aggregate_id TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 0,
    source_revision INTEGER,
    last_cursor INTEGER,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (aggregate_type, aggregate_id)
  )`,

  `CREATE TABLE IF NOT EXISTS behavior_cursors (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    head_cursor INTEGER NOT NULL DEFAULT 0,
    oldest_cursor INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL
  )`,

  // DEPRECATED：删除 capability 已迁到 D1 `deletion_receipts`（Task 7）。保留旧表只为不破坏
  // 已存在的 DO；新代码不写入，也不在 deleteAllData 中依赖它。
  `CREATE TABLE IF NOT EXISTS deletion_receipts (
    receipt_hash TEXT PRIMARY KEY,
    connection_id TEXT,
    deleted_at TEXT NOT NULL,
    revision INTEGER NOT NULL,
    created_at TEXT NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS outbox (
    id TEXT PRIMARY KEY,
    event_id TEXT NOT NULL,
    topic TEXT NOT NULL,
    payload TEXT NOT NULL,
    created_at TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TEXT,
    delivered_at TEXT,
    last_error TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_outbox_pending ON outbox (delivered_at, next_attempt_at)`,
];

/** 建表、建索引并记录 schema 版本；可重复执行。 */
export function initSchema(sql: SqlDb): void {
  for (const statement of STATEMENTS) sql.exec(statement);

  sql
    .prepare(
      `INSERT INTO meta (key, value, updated_at)
       VALUES ('schema_version', ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )
    .run(String(SCHEMA_VERSION));

  sql
    .prepare(
      `INSERT OR IGNORE INTO behavior_cursors (id, head_cursor, oldest_cursor, updated_at)
       VALUES (1, 0, 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`,
    )
    .run();
}
