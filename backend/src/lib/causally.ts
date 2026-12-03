// CausallyID（三产品统一账号服务）的令牌与账号删除事件校验。
//
// - 访问令牌：issuer 由运行时配置（CAUSALLY_ISSUER），先读发现文档拿到 issuer 与 jwks_uri，再验签（RS256）。
//   普通客户端来自 CAUSALLY_CLIENT_IDS；专用路由可另指定一个委托客户端。两者分别核对受众。
// - 账号删除：CausallyID 的 RISC 推送，请求体是 secevent+jwt。typ 必须是 secevent+jwt、算法 ES256，
//   公钥固定在 <issuer>/security-events/jwks.json（与访问令牌的 JWKS 不同）。
//   校验失败抛 TokenError，调用方必须返回 4xx 且不删除任何数据。
import { createRemoteJWKSet, decodeProtectedHeader, jwtVerify, type JWTPayload } from 'jose';

export const ACCOUNT_PURGED = 'https://schemas.openid.net/secevent/risc/event-type/account-purged';
export const ACCESS_TOKEN_ALG = 'RS256';
export const DELETION_EVENT_ALG = 'ES256';
export const DELETION_EVENT_TYP = 'secevent+jwt';

export type Need = 'read' | 'write';

/** JellIt 的 scope。behavior/handoff 使用各自的最小权限，不继承 items.*。 */
export const NEED_SCOPES: Record<Need, string> = {
  read: 'jellit.items.read',
  write: 'jellit.items.write',
};
export const DECLARED_SCOPES = [
  'jellit.items.read',
  'jellit.items.write',
  'jellit.behavior.read',
  'jellit.behavior.write',
  'jellit.feedback.write',
  'jellit.handoff.read',
  'jellit.handoff.write',
] as const;

export class TokenError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'TokenError';
  }
}

const trimSlash = (url: string) => url.replace(/\/+$/, '');

export function csv(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

type Discovery = { issuer: string; jwksUri: string };
const discoveryCache = new Map<string, Promise<Discovery>>();

/** 读（并缓存）CausallyID 的发现文档。issuer 可带或不带结尾斜杠。 */
export function discoveryFor(issuer: string): Promise<Discovery> {
  const base = trimSlash(issuer);
  let pending = discoveryCache.get(base);
  if (!pending) {
    pending = (async () => {
      const res = await fetch(`${base}/.well-known/openid-configuration`, { headers: { accept: 'application/json' } });
      if (!res.ok) throw new TokenError(`发现文档读取失败（${res.status}）`);
      const meta = (await res.json()) as { issuer?: unknown; jwks_uri?: unknown };
      if (typeof meta.issuer !== 'string' || typeof meta.jwks_uri !== 'string') {
        throw new TokenError('发现文档缺少 issuer 或 jwks_uri');
      }
      if (trimSlash(meta.issuer) !== base) throw new TokenError('发现文档 issuer 不匹配');
      return { issuer: meta.issuer, jwksUri: meta.jwks_uri };
    })();
    discoveryCache.set(base, pending);
    pending.catch(() => discoveryCache.delete(base)); // 网络错误不长期缓存
  }
  return pending;
}

const jwksCache = new Map<string, ReturnType<typeof createRemoteJWKSet>>();
function jwksFor(url: string) {
  let set = jwksCache.get(url);
  if (!set) {
    set = createRemoteJWKSet(new URL(url));
    jwksCache.set(url, set);
  }
  return set;
}

function grantedScopes(payload: JWTPayload): Set<string> {
  if (Array.isArray(payload.scp)) return new Set(payload.scp.filter((s): s is string => typeof s === 'string'));
  if (typeof payload.scope === 'string') return new Set(payload.scope.split(' ').filter(Boolean));
  return new Set();
}

export interface AccessTokenOptions {
  /** CausallyID issuer（运行时配置），带不带结尾斜杠均可。 */
  issuer: string;
  /** 允许的客户端/受众：jellit-app、jellit-web。 */
  clientIds: string[];
  /** 当前方法及路由额外接受的客户端，必须有签名的 client_id。 */
  delegatedClient?: 'sayit-jellit-handoff' | 'gleanit-jellit-reader';
  /** 需要的 JellIt scope。 */
  scope?: string;
}

/** 校验 CausallyID 访问令牌；失败抛 TokenError。返回声明（含 sub）。 */
export async function verifyAccessToken(token: string, options: AccessTokenOptions): Promise<JWTPayload> {
  const allowed = new Set(options.clientIds);
  if (!options.issuer) throw new TokenError('未配置 CausallyID issuer');
  if (allowed.size === 0) throw new TokenError('未配置 CausallyID 客户端');

  const { issuer, jwksUri } = await discoveryFor(options.issuer);
  let payload: JWTPayload;
  try {
    ({ payload } = await jwtVerify(token, jwksFor(jwksUri), {
      issuer,
      requiredClaims: ['exp'],
      algorithms: [ACCESS_TOKEN_ALG],
      clockTolerance: 5,
    }));
  } catch (err) {
    throw new TokenError(`令牌无效：${(err as Error).message}`, { cause: err });
  }

  const clientId = payload.client_id;
  if (options.delegatedClient && !clientId) throw new TokenError('委托路由缺少客户端');
  const delegated = options.delegatedClient !== undefined && clientId === options.delegatedClient;
  if (clientId !== undefined && !delegated && (typeof clientId !== 'string' || !allowed.has(clientId))) {
    throw new TokenError('令牌客户端未知');
  }
  if (payload.aud === undefined) {
    if (!clientId) throw new TokenError('令牌缺少受众');
  } else {
    const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!aud.every(a => typeof a === 'string') || !aud.some(a => options.delegatedClient ? a === clientId : allowed.has(a))) {
      throw new TokenError('令牌受众未知');
    }
  }

  if (typeof payload.sub !== 'string' || !payload.sub) throw new TokenError('令牌缺少 sub');
  if (options.scope && !grantedScopes(payload).has(options.scope)) {
    throw new TokenError(`令牌缺少权限：${options.scope}`);
  }
  return payload;
}

export type VerifyJwtOptions = AccessTokenOptions & { need?: Need };

/** 校验访问令牌并返回 sub。 */
export async function verifyJwt(token: string, options: VerifyJwtOptions): Promise<string> {
  const needs = options.need ?? 'read';
  const payload = await verifyAccessToken(token, { ...options, scope: NEED_SCOPES[needs] });
  return payload.sub as string;
}

export interface DeletionEventOptions {
  issuer: string;
  clientIds: string[];
  now?: number;
}

/**
 * 校验账号删除事件（account-purged），通过时返回 { sub, jti }。
 * 失败抛 TokenError；调用方不得在失败路径删除任何数据。
 */
export async function verifyDeletionEvent(
  token: string,
  options: DeletionEventOptions,
): Promise<{ sub: string; jti: string }> {
  const base = trimSlash(options.issuer);
  const allowed = options.clientIds.filter(Boolean);
  if (!base) throw new TokenError('未配置 CausallyID issuer');
  if (allowed.length === 0) throw new TokenError('未配置 CausallyID 客户端');
  const now = options.now ?? Date.now();

  let typ: unknown;
  try {
    typ = decodeProtectedHeader(token).typ;
  } catch (err) {
    throw new TokenError('事件无效：不是 JWT', { cause: err });
  }
  if (typ !== DELETION_EVENT_TYP) throw new TokenError('事件无效：typ 不是 secevent+jwt');

  const jwks = jwksFor(`${base}/security-events/jwks.json`);
  let payload: JWTPayload;
  try {
    ({ payload } = await jwtVerify(token, jwks, {
      algorithms: [DELETION_EVENT_ALG],
      issuer: [base, `${base}/`],
      audience: allowed,
      currentDate: new Date(now),
    }));
  } catch (err) {
    throw new TokenError(`事件无效：${(err as Error).message}`, { cause: err });
  }
  if (typeof payload.iat === 'number' && payload.iat * 1000 > now + 5 * 60_000) {
    throw new TokenError('事件无效：iat 在未来');
  }

  const events = payload.events as
    | Record<string, { subject?: { subject_type?: unknown; iss?: unknown; sub?: unknown } }>
    | undefined;
  const subject = events?.[ACCOUNT_PURGED]?.subject;
  if (
    typeof subject?.sub !== 'string' ||
    !subject.sub ||
    subject.subject_type !== 'iss-sub' ||
    typeof subject.iss !== 'string' ||
    trimSlash(subject.iss) !== base
  ) {
    throw new TokenError('事件无效：缺少账号清除事件或主体不匹配');
  }
  if (typeof payload.jti !== 'string' || !payload.jti) throw new TokenError('事件无效：缺少 jti');

  return { sub: subject.sub, jti: payload.jti };
}

/** deleted_subs 只存 sub 的 sha256，不存原 sub。与 D1（Task 3）和 R2 键的 sub_hash 同一算法。 */
export async function subHash(sub: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(sub));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export type DeletionDb = Pick<D1Database, 'prepare' | 'batch'>;

export async function isDeleted(db: DeletionDb, sub: string): Promise<boolean> {
  const row = await db
    .prepare('SELECT 1 AS x FROM deleted_subs WHERE sub_hash = ?')
    .bind(await subHash(sub))
    .first();
  return row !== null;
}

/**
 * 记录一次账号删除（幂等）：同一个 D1 batch 里写 deleted_subs 墓碑、pending_deletions 任务，
 * 以及可选的 deletion_receipts capability 回执。墓碑只存 sub_hash（重复推送不新增）；
 * 任务暂时保留原始 sub 与 jti，供 DO/R2 清理消费者定位数据。Task 8 消费者完成清理后删除整行；
 * 重放会重建 pending 行，但 deleted_subs 继续阻断访问。
 * 调用方只有在 batch 提交后才可能回 202；回执与删除任务同批提交，不会出现“有回执没有删除任务”。
 */
export async function recordDeletion(
  db: DeletionDb,
  sub: string,
  jti: string,
  options: { receiptKind?: string; receiptVersion?: number } = {},
): Promise<{ subHash: string; jti: string; state: 'pending' }> {
  if (!jti) throw new TokenError('删除事件缺少 jti');
  const hash = await subHash(sub);
  const now = Date.now();
  const statements = [
    db.prepare('INSERT OR IGNORE INTO deleted_subs (sub_hash, deleted_at) VALUES (?, ?)').bind(hash, now),
    db
      .prepare(
        'INSERT OR IGNORE INTO pending_deletions (sub_hash, sub, jti, state, created_at) VALUES (?, ?, ?, ?, ?)',
      )
      .bind(hash, sub, jti, 'pending', now),
  ];
  if (options.receiptKind === 'account_purged') {
    // 账号清除是更强的删除：升级先前 user_data_delete 回执的时间与 kind；
    // 同一 account_purged 重放保留第一次删除时间。purge 完成前 state 回到 scheduled。
    statements.push(
      db
        .prepare(
          `INSERT INTO deletion_receipts (sub_hash, deleted_at, kind, version, state)
           VALUES (?, ?, 'account_purged', ?, 'scheduled')
           ON CONFLICT(sub_hash) DO UPDATE SET
             deleted_at = CASE
               WHEN deletion_receipts.kind = 'account_purged' THEN deletion_receipts.deleted_at
               ELSE excluded.deleted_at
             END,
             kind = 'account_purged',
             version = MAX(deletion_receipts.version, excluded.version),
             state = CASE
               WHEN deletion_receipts.kind = 'account_purged' AND deletion_receipts.state = 'complete' THEN 'complete'
               ELSE 'scheduled'
             END`,
        )
        .bind(hash, now, options.receiptVersion ?? 1),
    );
  } else if (options.receiptKind) {
    statements.push(
      db
        .prepare(
          "INSERT OR IGNORE INTO deletion_receipts (sub_hash, deleted_at, kind, version, state) VALUES (?, ?, ?, ?, 'scheduled')",
        )
        .bind(hash, now, options.receiptKind, options.receiptVersion ?? 1),
    );
  }
  await db.batch(statements);
  return { subHash: hash, jti, state: 'pending' };
}

/** 旧名兼容：记录删除任务，语义与 recordDeletion 相同。 */
export const purgeAccount = recordDeletion;
