import adminTheme from './admin-theme.generated.json';
import { Hono, type Context } from 'hono';
import type { AppEnv } from '../app';
import type { Env } from '../config';
import type { UserData } from '../store/user-data';
import { makeDb, type Db } from '../db';
import { getConfig, putConfig, invalidateConfig } from '../lib/config-store';
import { constantTimeEq, createSessionToken, verifySessionToken, setAdminCookie, clearAdminCookie, requireAdmin } from '../lib/admin-auth';
import { listModelProviders } from '../lib/llm';
import { backfillAdminConfig, BACKFILL_CONFIG_KEYS } from '../lib/legacy-config';
import { DEFAULT_ALERT_CONFIG, sendGitHubIssue, sendSmtpMail, type AlertConfig } from '../lib/alerts';
import {
  listAgentDocs,
  upsertAgentDoc,
  deleteAgentDoc,
  reorderAgentDocs,
  buildSystemPromptWithDocs,
  invalidateAgentDocs,
} from '../services/agent-docs';
import { listMemories } from '../services/memory';
import { runAgent } from '../services/agent';
import { consumePendingDeletions } from '../services/deletion-consumer';
import { DomainError } from '../do/tx';
import { restoreAccountObject, StorageError } from '../storage/r2';
import {
  DELETION_ALERT_COOLDOWN_MS,
  lastDeletionAlertAt,
  metaSummary,
  pendingDeletionBacklog,
  recordDeletionAlert,
  type PendingDeletionBacklog,
} from '../meta/d1';

type AdminEnv = { Bindings: Env; Variables: AppEnv['Variables'] & { db?: Db } };

export const admin = new Hono<AdminEnv>();

// LEGACY：旧 Node 数据服务（data/）只保留一个显式例外——退役前的一次性配置回填。
// 它必须在旧服务关停前读取 system_config，因此保留 JNIFY_DATA_*（Worker secrets）；
// 回填完成、admin_config 核对后即可删除该端点与 secrets。除此之外 admin 不读旧库。
export const LEGACY_BACKFILL_ROUTE = '/api/config/backfill' as const;

// ---- 鉴权中间件（/admin/api/*） ----
admin.use('/api/*', async (c, next) => {
  // 登录/登出放行（登录无 cookie 必然 401；登出仅需清 cookie）
  if (c.req.path.endsWith('/api/login') || c.req.path.endsWith('/api/logout')) return next();
  const okAdmin = await requireAdmin(c);
  if (!okAdmin) return c.json({ detail: 'unauthorized' }, 401);
  await next();
});

function schemaNotReady(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /no such table|no such column/i.test(message);
}

/** 0001 未应用时，配置/文档路由与 /api/meta 一样返回 503，而不是 500。 */
async function requireMetaSchema(c: Context<AdminEnv>, next: () => Promise<void>): Promise<Response | void> {
  if (!c.env.DB) return c.json({ detail: 'd1 not bound' }, 503);
  try {
    await c.env.DB.prepare('SELECT 1 FROM admin_config LIMIT 1').first();
  } catch (err) {
    if (schemaNotReady(err)) return c.json({ detail: 'd1 schema not ready' }, 503);
    throw err;
  }
  await next();
}

admin.use('/api/config/*', requireMetaSchema);
admin.use('/api/docs', requireMetaSchema);
admin.use('/api/docs/*', requireMetaSchema);
admin.use('/api/alerts/*', requireMetaSchema);
admin.use('/api/playground', requireMetaSchema);

// 唯一例外：只有回填端点注入旧库客户端。未配置 JNIFY_DATA_* 时不注入，端点自身返回 503。
admin.use(LEGACY_BACKFILL_ROUTE, async (c, next) => {
  if (c.env.JNIFY_DATA_URL && c.env.JNIFY_DATA_KEY) {
    c.set('db', makeDb(c.env.JNIFY_DATA_URL, c.env.JNIFY_DATA_KEY));
  }
  await next();
});

const ALERT_SEND_TIMEOUT_MS = 10_000;

type DeletionAlertStatus = {
  scheduled: boolean;
  reason: 'none' | 'disabled' | 'cooldown' | 'scheduled';
};

/** 响应先返回；SMTP/GitHub 发送放到 waitUntil，不占用 GET。 */
function scheduleAfterResponse(c: Context<AdminEnv>, task: Promise<void>): void {
  try {
    c.executionCtx.waitUntil(task);
  } catch {
    // 没有 ExecutionContext（单测或内部调用）：不阻塞响应，也不等待告警。
    void task;
  }
}

/** 给发送通道一个上限，避免挂住的 SMTP/GitHub 一直占用后台任务。 */
async function settleWithin(promise: Promise<boolean>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** 走已有告警通道；至少一个通道成功才算发送成功。 */
async function sendDeletionAlert(env: Env, config: AlertConfig, backlog: PendingDeletionBacklog): Promise<boolean> {
  const oldestHours = Math.floor((backlog.oldestAgeMs ?? 0) / 3_600_000);
  const title = `[JellIt] ${backlog.olderThan24h} 条账号删除任务超过 24h 未完成`;
  const body = `待执行账号删除：${backlog.olderThan24h} 条，最旧 ${oldestHours} 小时。state 分布：${JSON.stringify(backlog.byState)}。请检查删除消费者。`;
  const [github, email] = await Promise.all([
    sendGitHubIssue(env, title, body).catch(() => false),
    config.toEmail
      ? sendSmtpMail(env, config.toEmail, title, `<p>${body}</p>`).catch(() => false)
      : Promise.resolve(false),
  ]);
  return github || email;
}

/** 告警配置来自 D1 admin_config（/admin/api/config/alerts）；缺表时按默认配置。 */
async function configuredAlertConfig(c: Context<AdminEnv>): Promise<AlertConfig> {
  try {
    return (await getConfig(c.env.DB, 'alerts', DEFAULT_ALERT_CONFIG)).value as AlertConfig;
  } catch {
    return DEFAULT_ALERT_CONFIG;
  }
}

/** 管理面按 userId 取该用户的 DO；未绑定返回 null（路由 503）。 */
function adminHub(c: Context<AdminEnv>, userId: string): UserData | null {
  if (!c.env.USER_HUB) return null;
  return c.env.USER_HUB.get(c.env.USER_HUB.idFromName(userId)) as unknown as UserData;
}

/** DO RPC 会丢失 class 身份；优先读可序列化 status，再按 name 兜底。 */
function adminDomainStatus(err: unknown): number | null {
  if (err instanceof DomainError) return err.status;
  if (err && typeof err === 'object') {
    const status = (err as { status?: unknown }).status;
    if (typeof status === 'number' && status >= 400 && status <= 599) return status;
    switch ((err as { name?: unknown }).name) {
      case 'BadRequestError':
        return 400;
      case 'NotFoundError':
        return 404;
      case 'ConflictError':
        return 409;
      case 'CursorGoneError':
        return 410;
    }
  }
  return null;
}

// ---- Task 8 运维：DO 备份恢复与删除消费者（管理员会话保护） ----
admin.post('/api/accounts/:userId/dump', async (c) => {
  const hub = adminHub(c, c.req.param('userId'));
  if (!hub) return c.json({ detail: 'user hub not bound' }, 503);
  return c.json(await hub.exportDump());
});

admin.post('/api/accounts/:userId/restore', async (c) => {
  const hub = adminHub(c, c.req.param('userId'));
  if (!hub) return c.json({ detail: 'user hub not bound' }, 503);
  try {
    const dump = await c.req.json();
    return c.json(await hub.importDump(dump));
  } catch (err) {
    const status = adminDomainStatus(err) ?? 400;
    return c.json({ detail: err instanceof Error ? err.message : 'restore failed' }, status as 400 | 404 | 409 | 410 | 503);
  }
});

admin.post('/api/accounts/:userId/objects/restore', async (c) => {
  const body = await c.req.json<{ key?: unknown; content_base64?: unknown; content_type?: unknown }>();
  if (typeof body.key !== 'string' || typeof body.content_base64 !== 'string') {
    return c.json({ detail: 'key and content_base64 are required' }, 422);
  }
  let bytes: Uint8Array;
  try {
    bytes = Uint8Array.from(atob(body.content_base64), (char) => char.charCodeAt(0));
  } catch {
    return c.json({ detail: 'invalid content_base64' }, 400);
  }
  try {
    const out = await restoreAccountObject(
      c.env,
      c.req.param('userId'),
      body.key,
      bytes,
      typeof body.content_type === 'string' ? body.content_type : undefined,
    );
    return c.json(out);
  } catch (err) {
    if (!(err instanceof StorageError)) throw err;
    const status =
      err.code === 'account_deleted'
        ? 410
        : err.code === 'account_deleting'
          ? 409
          : err.code === 'r2_not_bound' || err.code === 'd1_not_bound' || err.code === 'r2_operation_failed' || err.code === 'd1_operation_failed'
            ? 503
            : 400;
    return c.json({ detail: err.message }, status as 400 | 404 | 409 | 410 | 503);
  }
});

admin.post('/api/deletions/consume', async (c) => {
  if (!c.env.DB || !c.env.USER_HUB || !c.env.JELLIT_OBJECTS) {
    return c.json({ detail: 'deletion consumer bindings not ready' }, 503);
  }
  try {
    return c.json(await consumePendingDeletions(c.env, { limit: 20 }));
  } catch (err) {
    console.error('deletion consumer failed', { message: err instanceof Error ? err.message : String(err) });
    return c.json({ detail: 'deletion consumer failed' }, 503);
  }
});

// ---- D1 管理元数据（账号/设备/到期窗口/对象索引/用量/删除积压；只有计数，无正文） ----
admin.get('/api/meta', async (c) => {
  const db = c.env.DB;
  if (!db) return c.json({ detail: 'd1 not bound' }, 503);
  try {
    const now = Date.now();
    const [summary, pendingDeletions] = await Promise.all([
      metaSummary(db, now),
      pendingDeletionBacklog(db, now),
    ]);
    const alertConfig = await configuredAlertConfig(c);
    const lastAlertAt = await lastDeletionAlertAt(db);
    const configKeys = await db
      .prepare(
        `SELECT key FROM admin_config WHERE key IN (${BACKFILL_CONFIG_KEYS.map(() => '?').join(', ')})`,
      )
      .bind(...BACKFILL_CONFIG_KEYS)
      .all<{ key: string }>();
    const presentKeys = new Set(configKeys.results.map((row) => row.key));
    const legacyConfigured = Boolean(c.env.JNIFY_DATA_URL && c.env.JNIFY_DATA_KEY);
    const missingKeys = legacyConfigured ? BACKFILL_CONFIG_KEYS.filter((key) => !presentKeys.has(key)) : [];
    const configBackfill = {
      legacy_source_configured: legacyConfigured,
      admin_config_rows: presentKeys.size,
      missing_keys: [...missingKeys],
      needs_backfill: missingKeys.length > 0,
    };
    if (configBackfill.needs_backfill) {
      console.warn(
        `[jellit] admin_config 缺少 ${missingKeys.join('/')} 而 JNIFY_DATA_* 仍配置；先执行 POST /admin/api/config/backfill，再退役旧数据服务。`,
      );
    }

    let deletionAlert: DeletionAlertStatus;
    if (pendingDeletions.olderThan24h === 0) {
      deletionAlert = { scheduled: false, reason: 'none' };
    } else if (!alertConfig.enabled) {
      deletionAlert = { scheduled: false, reason: 'disabled' };
    } else if (lastAlertAt !== null && now - lastAlertAt < DELETION_ALERT_COOLDOWN_MS) {
      deletionAlert = { scheduled: false, reason: 'cooldown' };
    } else {
      deletionAlert = { scheduled: true, reason: 'scheduled' };
      const task = (async () => {
        const sent = await settleWithin(
          sendDeletionAlert(c.env, alertConfig, pendingDeletions),
          ALERT_SEND_TIMEOUT_MS,
        );
        if (sent) await recordDeletionAlert(db, Date.now());
      })().catch(() => {});
      scheduleAfterResponse(c, task);
    }
    return c.json({ ...summary, pendingDeletions, deletionAlert, configBackfill });
  } catch (err) {
    if (schemaNotReady(err)) return c.json({ detail: 'd1 schema not ready' }, 503);
    throw err;
  }
});

// ---- 会话 ----
admin.post('/api/login', async (c) => {
  const env = c.env;
  const body = await c.req.json<{ username?: string; password?: string }>();
  const username = body.username ?? '';
  const password = body.password ?? '';
  if (!env.ADMIN_USERNAME || !env.ADMIN_PASSWORD || !env.SESSION_SECRET) {
    return c.json({ detail: 'admin not configured (ADMIN_USERNAME/ADMIN_PASSWORD/SESSION_SECRET)' }, 503);
  }
  if (constantTimeEq(username, env.ADMIN_USERNAME) && constantTimeEq(password, env.ADMIN_PASSWORD)) {
    const token = await createSessionToken(env.SESSION_SECRET, username);
    setAdminCookie(c, token);
    return c.json({ ok: true });
  }
  return c.json({ detail: 'invalid credentials' }, 401);
});

admin.post('/api/logout', (c) => {
  clearAdminCookie(c);
  return c.json({ ok: true });
});

admin.get('/api/session', async (c) => {
  const secret = c.env.SESSION_SECRET;
  const cookie = (c.req.raw.headers.get('cookie') ?? '').match(/jnify_admin=([^;]+)/)?.[1];
  if (!secret || !cookie) return c.json({ authenticated: false });
  const username = await verifySessionToken(secret, cookie);
  return c.json({ authenticated: username !== null, username });
});

// ---- LLM 配置（热加载） ----
admin.get('/api/config/llm', async (c) => {
  if (!c.env.DB) return c.json({ detail: 'd1 not bound' }, 503);
  const { value } = await getConfig(c.env.DB, 'llm', { providers: [], order: [], timeoutMs: 30000, maxToolIterations: 6 });
  return c.json(value);
});

admin.put('/api/config/llm', async (c) => {
  const db = c.env.DB;
  if (!db) return c.json({ detail: 'd1 not bound' }, 503);
  const body = await c.req.json<Record<string, unknown>>();
  const providers = Array.isArray(body.providers) ? body.providers : [];
  const normalized = {
    providers,
    order: Array.isArray(body.order) ? body.order : providers.map((p) => (p as { id?: string }).id ?? ''),
    timeoutMs: typeof body.timeoutMs === 'number' ? body.timeoutMs : 30000,
    maxToolIterations: typeof body.maxToolIterations === 'number' ? body.maxToolIterations : 6,
  };
  const { version } = await putConfig(db, 'llm', normalized);
  invalidateConfig('llm');
  return c.json({ ok: true, version });
});

// ---- models.dev 动态模型列表 ----
admin.get('/api/models/providers', async (c) => {
  try {
    return c.json(await listModelProviders());
  } catch (e) {
    return c.json({ detail: (e as Error).message }, 502);
  }
});

admin.get('/api/models/provider/:id', async (c) => {
  try {
    const providers = await listModelProviders();
    const p = providers.find((x) => x.id === c.req.param('id'));
    if (!p) return c.json({ detail: 'provider not found' }, 404);
    return c.json(p);
  } catch (e) {
    return c.json({ detail: (e as Error).message }, 502);
  }
});

// ---- 告警配置 ----
admin.get('/api/config/alerts', async (c) => {
  if (!c.env.DB) return c.json({ detail: 'd1 not bound' }, 503);
  const { value } = await getConfig(c.env.DB, 'alerts', DEFAULT_ALERT_CONFIG);
  return c.json(value);
});

admin.put('/api/config/alerts', async (c) => {
  const db = c.env.DB;
  if (!db) return c.json({ detail: 'd1 not bound' }, 503);
  const body = await c.req.json<Partial<AlertConfig>>();
  const { value } = await getConfig(db, 'alerts', DEFAULT_ALERT_CONFIG);
  const merged: AlertConfig = {
    enabled: typeof body.enabled === 'boolean' ? body.enabled : (value as AlertConfig).enabled,
    complaintRateThreshold: Number.isFinite(Number(body.complaintRateThreshold)) ? Number(body.complaintRateThreshold) : (value as AlertConfig).complaintRateThreshold,
    degradationRateThreshold: Number.isFinite(Number(body.degradationRateThreshold)) ? Number(body.degradationRateThreshold) : (value as AlertConfig).degradationRateThreshold,
    toEmail: typeof body.toEmail === 'string' && body.toEmail ? body.toEmail : (value as AlertConfig).toEmail,
  };
  const { version } = await putConfig(db, 'alerts', merged);
  invalidateConfig('alerts');
  return c.json({ ok: true, version });
});

// ---- LEGACY（唯一例外，退役后可删）：jnify-data system_config → D1 admin_config ----
// 必须在旧 Node 服务关停前执行：先 dry_run，再写入，核对 admin_config 后才退役服务。
// dry_run 只报告；重复执行时值未变的 key 跳过，不递增 version。未配置 JNIFY_DATA_* 时 503。
admin.post(LEGACY_BACKFILL_ROUTE, async (c) => {
  const db = c.env.DB;
  if (!db) return c.json({ detail: 'd1 not bound' }, 503);
  const legacy = c.get('db');
  if (!legacy) return c.json({ detail: 'legacy data service not configured' }, 503);
  const body = await c
    .req
    .json<{ dry_run?: boolean; keys?: string[] }>()
    .catch((): { dry_run?: boolean; keys?: string[] } => ({}));
  try {
    const report = await backfillAdminConfig(db, legacy, {
      dryRun: body.dry_run === true,
      keys: Array.isArray(body.keys) ? body.keys : undefined,
    });
    if (!report.dry_run && report.imported.length > 0) invalidateAgentDocs();
    return c.json(report);
  } catch (err) {
    return c.json({ detail: 'legacy config backfill failed', error: (err as Error).message }, 502);
  }
});

admin.post('/api/alerts/test', async (c) => {
  const env = c.env;
  const body = await c.req.json<{ channel?: 'github' | 'email' | 'both' }>().catch((): { channel?: 'github' | 'email' | 'both' } => ({}));
  const channel = body.channel ?? 'both';
  const title = '[JellIt 告警测试] 配置验证';
  const content = '这是一条来自 admin 面板的测试告警。若您收到本条消息，说明告警通道配置正确。';
  const results: Record<string, boolean> = {};
  if (channel === 'github' || channel === 'both') results.github = await sendGitHubIssue(env, title, content);
  if (channel === 'email' || channel === 'both') {
    const { value } = await getConfig(c.env.DB, 'alerts', DEFAULT_ALERT_CONFIG);
    results.email = await sendSmtpMail(env, (value as AlertConfig).toEmail || 'j_nify@yeah.net', title, `<p>${content}</p>`);
  }
  return c.json({ ok: true, results });
});

// ---- Jennifer 官方文档集（保存即热重载） ----
admin.get('/api/docs', async (c) => {
  if (!c.env.DB) return c.json({ detail: 'd1 not bound' }, 503);
  return c.json(await listAgentDocs(c.env.DB));
});

admin.post('/api/docs', async (c) => {
  const body = await c.req.json<{ name?: string; kind?: string; content?: string; enabled?: boolean; sort_order?: number }>();
  const name = body.name?.trim();
  const content = body.content?.trim();
  if (!name || !content) return c.json({ detail: 'name and content are required' }, 422);
  if (!c.env.DB) return c.json({ detail: 'd1 not bound' }, 503);
  const doc = await upsertAgentDoc(c.env.DB, { name, kind: body.kind, content, enabled: body.enabled, sort_order: body.sort_order });
  return c.json(doc);
});

admin.put('/api/docs/reorder', async (c) => {
  const body = await c.req.json<{ ids?: string[] }>().catch(() => ({ ids: [] }));
  if (!Array.isArray(body.ids)) return c.json({ detail: 'ids required' }, 422);
  if (!c.env.DB) return c.json({ detail: 'd1 not bound' }, 503);
  await reorderAgentDocs(c.env.DB, body.ids);
  return c.json({ ok: true });
});

admin.put('/api/docs/:id', async (c) => {
  const body = await c.req.json<{ name?: string; kind?: string; content?: string; enabled?: boolean; sort_order?: number }>();
  const id = c.req.param('id');
  const name = body.name?.trim();
  const content = body.content?.trim();
  if (!name || !content) return c.json({ detail: 'name and content are required' }, 422);
  try {
    if (!c.env.DB) return c.json({ detail: 'd1 not bound' }, 503);
    const doc = await upsertAgentDoc(c.env.DB, { id, name, kind: body.kind, content, enabled: body.enabled, sort_order: body.sort_order });
    return c.json(doc);
  } catch {
    return c.json({ detail: 'doc not found' }, 404);
  }
});

admin.delete('/api/docs/:id', async (c) => {
  if (!c.env.DB) return c.json({ detail: 'd1 not bound' }, 503);
  const okDoc = await deleteAgentDoc(c.env.DB, c.req.param('id'));
  if (!okDoc) return c.json({ detail: 'doc not found' }, 404);
  return c.json({ ok: true });
});

// ---- 用户记忆管理（查看/删除；不提供编辑） ----
admin.get('/api/memories', async (c) => {
  const userId = c.req.query('user_id');
  if (!userId) return c.json({ detail: 'user_id is required' }, 422);
  const hub = adminHub(c, userId);
  if (!hub) return c.json({ detail: 'user hub not bound' }, 503);
  return c.json(await listMemories(hub));
});

admin.delete('/api/memories/:id', async (c) => {
  const userId = c.req.query('user_id');
  if (!userId) return c.json({ detail: 'user_id is required' }, 422);
  const hub = adminHub(c, userId);
  if (!hub) return c.json({ detail: 'user hub not bound' }, 503);
  const deleted = await hub.deleteMemory({ id: c.req.param('id') });
  if (!deleted) return c.json({ detail: 'memory not found' }, 404);
  return c.json({ ok: true });
});

// ---- LLM playground（prompt 装配预览 + 工具链 + 耗时） ----
admin.post('/api/playground', async (c) => {
  const hub = adminHub(c, '00000000-0000-0000-0000-000000000000');
  if (!hub) return c.json({ detail: 'user hub not bound' }, 503);
  const body = await c.req.json<{ message?: string; context?: Record<string, unknown>; new_session?: boolean; history?: { role: string; content: unknown }[] }>();
  const message = body.message?.trim();
  if (!message) return c.json({ detail: 'message is required' }, 422);
  const tz = 'UTC';
  const systemPrompt = await buildSystemPromptWithDocs(c.env.DB, hub, {
    newSession: body.new_session === true,
    timezone: tz,
  });
  const startedAt = Date.now();
  const out = await runAgent(hub, c.env.DB, message, body.history ?? [], {
    context: body.context,
    newSession: body.new_session === true,
  });
  return c.json({
    systemPrompt,
    promptTokens: Math.ceil(systemPrompt.length / 4),
    latencyMs: Date.now() - startedAt,
    reply: out.reply,
    toolResults: out.toolResults,
    degraded: out.degraded,
  });
});

// ---- 管理页 SPA ----
const SPA = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>JellIt Admin</title><script>${adminTheme.script}</script><style>
${adminTheme.css}

body{font-family:var(--qz-font-sans);background:var(--qz-void);color:var(--qz-ink);margin:0;padding:24px;max-width:960px;margin:0 auto}
h1{font-size:22px}.card{background:var(--qz-surface);border:1px solid var(--qz-line-control);border-radius:var(--qz-radius-md);padding:16px 20px;margin:16px 0}
h2{font-size:18px;margin:0}h3{font-size:15px;margin:18px 0 4px}
label{display:block;font-size:13px;color:var(--qz-ink-support);margin:10px 0 4px}input,select,textarea{width:100%;box-sizing:border-box;padding:8px;border:1px solid var(--qz-line-control);border-radius:8px;font-size:14px}
button{background:var(--qz-ink);color:var(--qz-ink-invert);border:0;border-radius:8px;padding:10px 18px;font-size:14px;cursor:pointer;margin:8px 8px 0 0}
button.ghost{background:var(--qz-surface);color:var(--qz-ink);border:1px solid var(--qz-line-control)}
button.mini{padding:6px 12px;margin:0}
.row{display:flex;gap:8px;align-items:center}.row>*{flex:1}.muted{color:var(--qz-ink-support);font-size:12px}
.chips{margin:4px 0 8px;display:flex;flex-wrap:wrap;gap:6px}
.chip{display:inline-flex;align-items:center;gap:6px;background:var(--qz-well);border:1px solid var(--qz-line-control);border-radius:999px;padding:4px 10px;font-size:13px;max-width:100%}
.chip .k{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:340px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
.chip .x{background:none;border:0;color:var(--qz-ink-support);font-size:15px;line-height:1;cursor:pointer;padding:0 2px}
.chip .x:hover{color:var(--qz-amber)}
.addrow{display:flex;gap:8px;align-items:center;margin-top:4px}.addrow input{flex:2}.addrow select{flex:3}
.draglist{list-style:none;padding:0;margin:6px 0}
.dragitem{display:flex;align-items:center;gap:8px;border:1px solid var(--qz-line-control);border-radius:8px;padding:6px 10px;margin:6px 0;background:var(--qz-surface)}
.dragitem.dragging{opacity:.45;border-style:dashed}
.handle{color:var(--qz-ink-subtle);cursor:grab;font-size:16px;user-select:none}
table{width:100%;border-collapse:collapse;font-size:13px}td,th{border-bottom:1px solid var(--qz-line-control);padding:8px;text-align:left}
pre{background:var(--qz-well);color:var(--qz-ice);padding:12px;border-radius:8px;overflow:auto;font-size:12px}
input,select,textarea{background:var(--qz-well);color:var(--qz-ink);font-family:inherit}
:focus-visible{outline:2px solid var(--qz-focus);outline-offset:2px}
.admin-heading{display:flex;align-items:center;justify-content:space-between;gap:10px}.admin-heading select{width:auto;min-height:44px}
.row>*,.addrow>*,.dragitem>*{min-width:0}.card{overflow-x:auto}
@media(max-width:600px){body{padding:12px}.card{padding:12px}.row,.addrow{flex-wrap:wrap}.addrow input,.addrow select{flex-basis:100%}}
</style></head><body>
<header class="admin-heading"><h1><span class="qz-wordmark">JellIt</span> Admin</h1>
<select aria-label="外观" data-jellit-theme><option value="dark">深色</option><option value="morning">晨光</option></select></header>
<div id="login" class="card" style="display:none">
  <label>用户名</label><input id="u" autocomplete="username">
  <label>密码</label><input id="p" type="password" autocomplete="current-password">
  <button onclick="login()">登录</button><span id="err" class="muted" style="color:var(--qz-amber)"></span>
</div>
<div id="app" style="display:none">
  <div class="card"><h2>LLM 配置（多 provider · 热加载）</h2>
    <div id="providers"></div>
    <button class="ghost" onclick="addProvider()">+ 添加 provider</button><span id="mdStatus" class="muted"></span>
    <h3>模型尝试顺序（providerID/modelID · 按序故障切换 · 可拖拽排序）</h3>
    <ul id="orderList" class="draglist"></ul>
    <div class="addrow"><select id="orderAdd"><option value="">— 添加 providerID/modelID —</option></select><button class="ghost mini" onclick="addOrderItem()">＋ 添加</button></div>
    <div class="row" style="margin-top:12px">
      <div><label>超时（ms）</label><input id="timeoutMs" type="number"></div>
      <div><label>最大工具迭代数</label><input id="maxIters" type="number"></div>
    </div>
    <br><button onclick="saveLlm()">保存 LLM 配置（立即生效）</button><span id="llmMsg" class="muted"></span>
  </div>
  <div class="card"><h2>告警配置</h2>
    <label>启用 <input id="alertsEnabled" type="checkbox" style="width:auto"></label>
    <label>投诉率阈值（0-1）</label><input id="complaintRate" type="number" step="0.01">
    <label>降级率阈值（0-1）</label><input id="degradationRate" type="number" step="0.01">
    <label>收件邮箱</label><input id="toEmail">
    <br><button onclick="saveAlerts()">保存告警配置</button>
    <button class="ghost" onclick="testAlerts()">发送测试告警</button><span id="alertMsg" class="muted"></span>
  </div>
  <div class="card"><h2>Jennifer 文档集（identity / workflow / tools · 保存即热重载）</h2>
    <div id="docs"></div>
    <h3>新建文档（可粘贴任何 skill / md 内容）</h3>
    <div class="row"><input id="docName" placeholder="文档名（如 my-skill）"><select id="docKind">
      <option value="custom">custom</option><option value="skill">skill</option><option value="identity">identity</option><option value="workflow">workflow</option><option value="tools">tools</option>
    </select></div>
    <textarea id="docContent" rows="6" placeholder="Markdown 内容"></textarea>
    <button class="ghost" onclick="addDoc()">新建文档（保存即生效）</button><span id="docMsg" class="muted"></span>
  </div>
  <div class="card"><h2>用户记忆（查看/删除）</h2>
    <div class="row"><input id="memUserId" placeholder="用户 id (uuid)"><button class="ghost" onclick="loadMemories()">加载</button></div>
    <div id="memories"></div>
  </div>
  <div class="card"><h2>LLM Playground（prompt 装配 + 工具链）</h2>
    <label>消息</label><input id="pgMsg" placeholder="对 Jennifer 说点什么">
    <label>context（可选 JSON，模拟设备本地数据原文）</label><textarea id="pgCtx" rows="3" placeholder='{"calendar_free_slots":[]}'></textarea>
    <label><input type="checkbox" id="pgNew"> 新会话（注入用户记忆文档）</label>
    <br><button class="ghost" onclick="runPlayground()">运行</button><span id="pgMsg2" class="muted"></span>
    <div id="pgOut"></div>
  </div>
</div>
<script>
const $=(id)=>document.getElementById(id);
async function j(url,opt={}){const r=await fetch(url,{headers:{'Content-Type':'application/json'},...opt});if(!r.ok){const e=await r.json().catch(()=>({}));throw new Error(e.detail||r.status)}return r.json()}
async function login(){try{await j('/admin/api/login',{method:'POST',body:JSON.stringify({username:$('u').value,password:$('p').value})});$('err').textContent='';init()}catch(e){$('err').textContent=e.message}}
async function logout(){await j('/admin/api/logout',{method:'POST'});location.reload()}
function esc(s){return String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))}
function dedupe(a){return Array.isArray(a)?[...new Set(a.filter(x=>typeof x==='string'&&x.trim()))]:[]}
let providers=[];
let order=[];let mdList=[];let mdLoaded=false;let mdError='';let dragFrom=-1;
function mdProvidersSorted(){return [...mdList].sort((a,b)=>(a.name||'').localeCompare(b.name||'','zh',{sensitivity:'base'})||a.id.localeCompare(b.id))}
function mdModelsOf(pid){const p=mdList.find(x=>x.id===pid);return p?[...p.models].sort((a,b)=>a.id.localeCompare(b.id)):[]}
function fuzzyModels(pid,q){
  const models=mdModelsOf(pid);const ql=q.trim().toLowerCase();
  if(!ql)return models;
  const scored=[];
  for(const m of models){
    const idl=m.id.toLowerCase(),nml=m.name.toLowerCase();
    if(!idl.includes(ql)&&!nml.includes(ql))continue;
    let s;if(idl===ql)s=0;else if(idl.startsWith(ql))s=1;else if(nml.startsWith(ql))s=2;else s=3;
    scored.push({m,s});
  }
  scored.sort((a,b)=>a.s-b.s||a.m.id.localeCompare(b.m.id));
  return scored.map(x=>x.m);
}
function renderProviderCard(p,idx){
  const keyChips=(p.apiKeys||[]).map((k,ki)=>'<span class="chip"><span class="k" title="'+esc(k)+'">'+esc(k)+'</span><button class="x" onclick="removeKey('+idx+','+ki+')" title="删除">×</button></span>').join('');
  const modelChips=(p.models||[]).map((m,mi)=>'<span class="chip">'+esc(m)+'<button class="x" onclick="removeModel('+idx+','+mi+')" title="删除">×</button></span>').join('');
  const provOpts=mdProvidersSorted().map(x=>'<option value="'+esc(x.id)+'"'+(x.id===p.id?' selected':'')+'>'+esc(x.name+'（'+x.id+'）')+'</option>').join('');
  return '<div class="card">'
    +'<div class="row"><select id="md-'+idx+'" onchange="pickProvider('+idx+')"><option value="">— 选择 models.dev 供应商（点选录入） —</option>'+provOpts+'</select></div>'
    +'<div class="row"><input placeholder="provider id" value="'+esc(p.id)+'" oninput="providers['+idx+'].id=this.value;onProviderEdited('+idx+')">'
    +'<input placeholder="名称" value="'+esc(p.name)+'" oninput="providers['+idx+'].name=this.value">'
    +'<select onchange="providers['+idx+'].type=this.value"><option value="openai-compatible"'+(p.type==='openai-compatible'?' selected':'')+'>OpenAI 兼容</option><option value="anthropic"'+(p.type==='anthropic'?' selected':'')+'>Anthropic(预留)</option></select></div>'
    +'<label>Base URL（点选供应商后自动带出，可手改）</label>'
    +'<input placeholder="https://api.openai.com/v1" value="'+esc(p.baseUrl||'')+'" oninput="providers['+idx+'].baseUrl=this.value">'
    +'<label>API Keys（可添加多项，每项独立删除）</label>'
    +'<div class="chips" id="keys-'+idx+'">'+(keyChips||'<span class="muted">尚未添加 API Key</span>')+'</div>'
    +'<div class="addrow"><input id="keyIn-'+idx+'" placeholder="粘贴 API Key，回车或点 ＋ 添加" onkeydown="keyDown(event,'+idx+',\\'key\\')"><button class="ghost mini" onclick="addKey('+idx+')">＋</button></div>'
    +'<label>模型（可添加多项，每项独立删除；支持模糊搜索）</label>'
    +'<div class="chips" id="models-'+idx+'">'+(modelChips||'<span class="muted">尚未添加模型</span>')+'</div>'
    +'<div class="addrow"><input id="msearch-'+idx+'" placeholder="输入字母模糊搜索模型，或直接手填模型 id（回车添加）" oninput="onModelSearch('+idx+')" onkeydown="keyDown(event,'+idx+',\\'model\\')">'
    +'<select id="mdm-'+idx+'"></select><button class="ghost mini" onclick="addModel('+idx+')">＋</button></div>'
    +'<div class="row" style="margin-top:10px"><label style="display:inline;margin:0"><input type="checkbox"'+(p.enabled!==false?' checked':'')+' onchange="providers['+idx+'].enabled=this.checked"> 启用</label>'
    +'<button class="ghost mini" onclick="removeProvider('+idx+')">删除 provider</button></div>'
    +'</div>';
}
function renderProviders(){
  const el=$('providers');el.innerHTML='';
  providers.forEach((p,idx)=>{el.insertAdjacentHTML('beforeend',renderProviderCard(p,idx));renderModelOptions(idx);});
  renderOrderList();
  $('timeoutMs').value=window.llmCfg.timeoutMs||30000;
  $('maxIters').value=window.llmCfg.maxToolIterations||6;
  if(mdError)$('mdStatus').textContent=mdError;
}
function renderModelOptions(idx){
  const sel=$('mdm-'+idx);if(!sel)return;
  const q=$('msearch-'+idx)?$('msearch-'+idx).value:'';
  const list=fuzzyModels(providers[idx].id,q);
  sel.innerHTML='<option value="">— 点选添加模型 —</option>'+list.map(m=>'<option value="'+esc(m.id)+'">'+esc(m.name+'（'+m.id+'）')+'</option>').join('');
}
function onModelSearch(idx){renderModelOptions(idx)}
function addProvider(){providers.push({id:'p'+Date.now().toString(36),name:'',type:'openai-compatible',baseUrl:'https://api.openai.com/v1',apiKeys:[],models:[],enabled:true});renderProviders()}
function removeProvider(idx){providers.splice(idx,1);renderProviders()}
function pickProvider(idx){const v=$('md-'+idx).value;if(!v)return;const p=mdList.find(x=>x.id===v);if(!p)return;providers[idx].id=p.id;providers[idx].name=p.name||p.id;providers[idx].type='openai-compatible';providers[idx].baseUrl=p.baseUrl||(p.id==='openai'?'https://api.openai.com/v1':'');renderProviders()}
function onProviderEdited(idx){renderModelOptions(idx);renderOrderList()}
function addKey(idx){const inp=$('keyIn-'+idx);const v=(inp.value||'').trim();if(!v)return;const arr=providers[idx].apiKeys=providers[idx].apiKeys||[];if(!arr.includes(v))arr.push(v);inp.value='';renderProviders()}
function removeKey(idx,ki){providers[idx].apiKeys.splice(ki,1);renderProviders()}
function addModel(idx){
  const sel=$('mdm-'+idx);const q=($('msearch-'+idx).value||'').trim();
  let v=sel&&sel.value?sel.value:(q||'');
  if(!v)return;
  const arr=providers[idx].models=providers[idx].models||[];
  if(!arr.includes(v))arr.push(v);
  $('msearch-'+idx).value='';sel.value='';
  renderProviders();
}
function removeModel(idx,mi){providers[idx].models.splice(mi,1);renderProviders()}
function keyDown(e,idx,kind){if(e.key==='Enter'){e.preventDefault();if(kind==='key')addKey(idx);else addModel(idx)}}
function allModelEntries(){
  const out=[];
  providers.forEach(p=>{if(!p.id)return;(p.models||[]).forEach(m=>{if(m)out.push(p.id+'/'+m)})});
  return out.sort((a,b)=>a.localeCompare(b));
}
function renderOrderList(){
  const ul=$('orderList');if(!ul)return;
  const entries=allModelEntries();const orderSet=new Set(order);
  ul.innerHTML=order.map((entry,i)=>{
    const known=entries.includes(entry);
    const opts=entries.filter(e=>!orderSet.has(e)||e===entry);
    const body=known
      ? '<select onchange="setOrderItem('+i+',this.value)"><option value="">— 选择 providerID/modelID —</option>'+opts.map(e=>'<option value="'+esc(e)+'"'+(e===entry?' selected':'')+'>'+esc(e)+'</option>').join('')+'</select>'
      : '<span class="muted">'+esc(entry)+'（已不在已添加模型中，保存时自动移除）</span>';
    return '<li class="dragitem" draggable="true" ondragstart="dragStart('+i+')" ondragover="event.preventDefault()" ondrop="dragDrop('+i+')" ondragend="dragEnd()"><span class="handle">☰</span>'+body+'<button class="x" onclick="removeOrderItem('+i+')" title="移除该项">−</button></li>';
  }).join('');
  const addSel=$('orderAdd');
  if(addSel){const avail=entries.filter(e=>!orderSet.has(e));addSel.innerHTML='<option value="">— 添加 providerID/modelID —</option>'+avail.map(e=>'<option value="'+esc(e)+'">'+esc(e)+'</option>').join('')}
}
function addOrderItem(){const v=$('orderAdd').value;if(!v)return;if(!order.includes(v))order.push(v);renderOrderList()}
function removeOrderItem(i){order.splice(i,1);renderOrderList()}
function setOrderItem(i,v){if(!v)return;order[i]=v;renderOrderList()}
function dragStart(i){dragFrom=i;event.target.classList.add('dragging')}
function dragEnd(){dragFrom=-1;document.querySelectorAll('.dragitem').forEach(el=>el.classList.remove('dragging'))}
function dragDrop(i){event.preventDefault();if(dragFrom<0||dragFrom===i)return;const m=order.splice(dragFrom,1)[0];order.splice(i,0,m);renderOrderList()}
async function loadCatalog(){if(mdLoaded)return;try{mdList=await j('/admin/api/models/providers');mdLoaded=true}catch(e){mdError='models.dev 不可用（仍可手填）：'+e.message}}
function normalizeOrder(o,ps){
  const out=[];
  (o||[]).forEach(e=>{
    if(typeof e!=='string'||!e)return;
    if(e.includes('/')){out.push(e);return}
    const p=ps.find(x=>x.id===e);
    if(p&&(p.models||[]).length)out.push(p.id+'/'+p.models[0]);
    else if(p)out.push(e);
  });
  return out;
}
async function saveLlm(){
  try{
    const entries=new Set(allModelEntries());
    const cfg={providers,order:order.filter(e=>entries.has(e)),timeoutMs:+$('timeoutMs').value,maxToolIterations:+$('maxIters').value};
    await j('/admin/api/config/llm',{method:'PUT',body:JSON.stringify(cfg)});
    $('llmMsg').textContent='已保存（立即生效）';
  }catch(e){$('llmMsg').textContent=e.message}
}
async function loadAlerts(){try{const a=await j('/admin/api/config/alerts');$('alertsEnabled').checked=!!a.enabled;$('complaintRate').value=a.complaintRateThreshold;$('degradationRate').value=a.degradationRateThreshold;$('toEmail').value=a.toEmail||''}catch(e){}}
async function saveAlerts(){try{await j('/admin/api/config/alerts',{method:'PUT',body:JSON.stringify({enabled:$('alertsEnabled').checked,complaintRateThreshold:+$('complaintRate').value,degradationRateThreshold:+$('degradationRate').value,toEmail:$('toEmail').value})});$('alertMsg').textContent='已保存'}catch(e){$('alertMsg').textContent=e.message}}
async function testAlerts(){try{const r=await j('/admin/api/alerts/test',{method:'POST',body:JSON.stringify({channel:'both'})});$('alertMsg').textContent='github='+r.results.github+' email='+r.results.email}catch(e){$('alertMsg').textContent=e.message}}
let docs=[];let memories=[];
async function loadDocs(){try{docs=await j('/admin/api/docs');renderDocs()}catch(e){$('docMsg').textContent=e.message}}
function renderDocs(){
  $('docs').innerHTML=docs.map((d,i)=>'<div class="card" style="margin:8px 0"><div class="row"><strong>'+esc(d.name)+'</strong><span class="muted">'+esc(d.kind)+' · v'+d.version+' · '+(d.enabled?'启用':'停用')+'</span><button class="mini ghost" onclick="moveDoc('+i+',-1)">↑</button><button class="mini ghost" onclick="moveDoc('+i+',1)">↓</button><button class="mini" onclick="toggleDoc('+i+')">'+(d.enabled?'停用':'启用')+'</button><button class="mini ghost" onclick="delDoc('+i+')">删除</button></div><textarea id="docc-'+i+'" rows="5">'+esc(d.content)+'</textarea><button class="ghost mini" onclick="saveDoc('+i+')">保存（热重载）</button></div>').join('');
}
async function addDoc(){try{const v={name:$('docName').value.trim(),kind:$('docKind').value,content:$('docContent').value};if(!v.name||!v.content){$('docMsg').textContent='名称与内容必填';return}await j('/admin/api/docs',{method:'POST',body:JSON.stringify(v)});$('docName').value='';$('docContent').value='';$('docMsg').textContent='已新建并热重载';loadDocs()}catch(e){$('docMsg').textContent=e.message}}
async function saveDoc(i){try{const d=docs[i];await j('/admin/api/docs/'+d.id,{method:'PUT',body:JSON.stringify({name:d.name,kind:d.kind,content:$('docc-'+i).value,enabled:d.enabled})});$('docMsg').textContent='已保存并热重载';loadDocs()}catch(e){$('docMsg').textContent=e.message}}
async function toggleDoc(i){try{const d=docs[i];await j('/admin/api/docs/'+d.id,{method:'PUT',body:JSON.stringify({name:d.name,kind:d.kind,content:d.content,enabled:!d.enabled})});loadDocs()}catch(e){}}
async function delDoc(i){try{await j('/admin/api/docs/'+docs[i].id,{method:'DELETE'});loadDocs()}catch(e){}}
async function moveDoc(i,dir){try{const ids=docs.map(d=>d.id);const jj=i+dir;if(jj<0||jj>=ids.length)return;[ids[i],ids[jj]]=[ids[jj],ids[i]];await j('/admin/api/docs/reorder',{method:'PUT',body:JSON.stringify({ids})});loadDocs()}catch(e){}}
async function loadMemories(){try{memories=await j('/admin/api/memories?user_id='+encodeURIComponent($('memUserId').value.trim()));$('memories').innerHTML='<table><tr><th>类型</th><th>内容</th><th>scope</th><th>更新时间</th><th></th></tr>'+memories.map((m,i)=>'<tr><td>'+esc(m.memory_type)+'</td><td>'+esc(m.content)+'</td><td>'+esc(m.scope)+'</td><td>'+esc((m.updated_at||'').slice(0,16))+'</td><td><button class="mini ghost" onclick="delMemoryIdx('+i+')">删除</button></td></tr>').join('')+'</table>'}catch(e){$('memories').innerHTML='<span class="muted">'+e.message+'</span>'}}
async function delMemoryIdx(i){try{await j('/admin/api/memories/'+memories[i].id+'?user_id='+encodeURIComponent($('memUserId').value.trim()),{method:'DELETE'});loadMemories()}catch(e){}}
async function runPlayground(){try{let ctx;const c=$('pgCtx').value.trim();ctx=c?JSON.parse(c):undefined;const started=Date.now();const r=await j('/admin/api/playground',{method:'POST',body:JSON.stringify({message:$('pgMsg').value,context:ctx,new_session:$('pgNew').checked})});$('pgOut').innerHTML='<p class="muted">耗时 '+(Date.now()-started)+' ms · 降级='+r.degraded+' · prompt≈'+r.promptTokens+' tokens</p><p><b>回复：</b>'+esc(r.reply)+'</p><h3>装配后的 system prompt</h3><pre>'+esc(r.systemPrompt)+'</pre><h3>工具结果</h3><pre>'+esc(JSON.stringify(r.toolResults,null,2))+'</pre>'}catch(e){$('pgOut').innerHTML='<span class="muted">'+e.message+'</span>'}}
async function init(){try{const s=await j('/admin/api/session');if(!s.authenticated){$('login').style.display='block';return}$('login').style.display='none';$('app').style.display='block';
const cfg=await j('/admin/api/config/llm');providers=(cfg.providers||[]).map(p=>({id:p.id||'',name:p.name||'',type:p.type||'openai-compatible',baseUrl:p.baseUrl||'',apiKeys:dedupe(p.apiKeys),models:dedupe(p.models),enabled:p.enabled!==false}));order=normalizeOrder(cfg.order||[],providers);window.llmCfg=cfg;await loadCatalog();renderProviders();loadAlerts();loadDocs();}catch(e){$('login').style.display='block'}}
init();
</script></body></html>`;

admin.get('/', (c) => c.html(SPA));
admin.get('/index.html', (c) => c.html(SPA));
// 已删除的旧接口不能落到 SPA 的 HTML 回退上。
admin.all('/api/*', (c) => c.json({ detail: 'not found' }, 404));
admin.all('*', (c) => c.html(SPA));
