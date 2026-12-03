// 账号删除：CausallyID 用 secevent+jwt（account-purged、ES256）推送到 POST /api/auth/events。
// 校验失败一律 400 且不删除任何东西；校验通过后在同一个 D1 batch 里写 deleted_subs（sub 的 sha256）
// 和 pending_deletions（原始 sub + jti 的持久删除任务），之后该 sub 的请求 410。
// DB 未绑定或写入失败时返回 503 deletion_not_ready，让平台继续重试，绝不丢事件。
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { makeApp } from '../src/app';
import type { Env } from '../src/config';

const CLIENT_IDS = ['jellit-app', 'jellit-web'];
const ACCOUNT_PURGED = 'https://schemas.openid.net/secevent/risc/event-type/account-purged';

type PendingRow = {
  sub: string;
  jti: string;
  state: string;
  created_at: number;
  completed_at: number | null;
  last_error: string | null;
};

/** 只实现 deleted_subs / pending_deletions 用到的语句，够路由与 410 路径使用。 */
class FakeD1 {
  rows = new Map<string, number>();
  pending = new Map<string, PendingRow>();
  receipts = new Map<string, { deleted_at: number; kind: string; version: number; state: string }>();
  statements: string[] = [];
  failNextBatch = false;
  /** 1-based：模拟 batch 中第 N 条语句失败。FakeD1 不做回滚，用于暴露非原子失败路径。 */
  failOnStatement = 0;

  prepare(sql: string) {
    return new FakeStatement(this, sql);
  }

  async batch(statements: FakeStatement[]) {
    if (this.failNextBatch) {
      this.failNextBatch = false;
      throw new Error('d1 unavailable');
    }
    const results = [];
    for (const [index, statement] of statements.entries()) {
      if (this.failOnStatement === index + 1) {
        this.failOnStatement = 0;
        throw new Error(`d1 statement ${index + 1} failed`);
      }
      results.push(await statement.run());
    }
    return results;
  }

  record(sql: string, args: unknown[]) {
    this.statements.push(sql);
    if (sql.includes('INSERT OR IGNORE INTO deleted_subs')) {
      const hash = String(args[0]);
      if (!this.rows.has(hash)) this.rows.set(hash, Number(args[1]));
      return;
    }
    if (sql.includes('INSERT OR IGNORE INTO pending_deletions')) {
      const hash = String(args[0]);
      if (!this.pending.has(hash)) {
        this.pending.set(hash, {
          sub: String(args[1]),
          jti: String(args[2]),
          state: 'pending',
          created_at: Number(args[3]),
          completed_at: null,
          last_error: null,
        });
      }
    }
    if (sql.includes('INSERT OR IGNORE INTO deletion_receipts')) {
      const hash = String(args[0]);
      if (!this.receipts.has(hash)) {
        this.receipts.set(hash, {
          deleted_at: Number(args[1]),
          kind: String(args[2]),
          version: Number(args[3]),
          state: 'scheduled',
        });
      }
    }
    if (sql.includes('INSERT INTO deletion_receipts') && !sql.includes('OR IGNORE')) {
      const hash = String(args[0]);
      const now = Number(args[1]);
      const version = Number(args[2]);
      const existing = this.receipts.get(hash);
      this.receipts.set(hash, {
        deleted_at: existing?.kind === 'account_purged' ? existing.deleted_at : now,
        kind: 'account_purged',
        version: Math.max(existing?.version ?? 0, version),
        state:
          existing?.kind === 'account_purged' && existing.state === 'complete'
            ? 'complete'
            : 'scheduled',
      });
    }
  }
}

class FakeStatement {
  constructor(
    private readonly db: FakeD1,
    readonly sql: string,
    readonly args: unknown[] = [],
  ) {}

  bind(...args: unknown[]) {
    return new FakeStatement(this.db, this.sql, args);
  }

  async first<T = unknown>(): Promise<T | null> {
    if (this.sql.trimStart().startsWith('SELECT') && this.db.rows.has(String(this.args[0]))) {
      return { x: 1 } as T;
    }
    return null;
  }

  async run() {
    this.db.record(this.sql, this.args);
    return { success: true, meta: { changes: 1 } };
  }
}

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

describe('POST /auth/events（CausallyID 账号删除）', () => {
  let server: Server;
  let issuer: string;
  let eventKey: CryptoKey;
  let otherEventKey: CryptoKey;
  let accessKey: CryptoKey;

  const signEvent = async (
    claims: Record<string, unknown>,
    options: { iss?: string; typ?: string; aud?: string; key?: CryptoKey } = {},
  ): Promise<string> => {
    const jwt = new SignJWT(claims).setProtectedHeader({
      alg: 'ES256',
      typ: options.typ ?? 'secevent+jwt',
      kid: 'event',
    });
    return jwt
      .setIssuer(options.iss ?? `${issuer}/`)
      .setAudience(options.aud ?? 'jellit-app')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(options.key ?? eventKey);
  };

  const eventClaims = (sub: string, jti = 'event-1') => ({
    jti,
    events: {
      [ACCOUNT_PURGED]: {
        subject: { subject_type: 'iss-sub', iss: issuer, sub },
      },
    },
  });

  const signAccess = (sub: string) =>
    new SignJWT({ sub, client_id: 'jellit-app', scp: ['jellit.items.read', 'jellit.items.write'] })
      .setProtectedHeader({ alg: 'RS256', kid: 'access' })
      .setIssuer(`${issuer}/`)
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(accessKey);

  const makeEnv = (db: FakeD1, consumerReady = '1'): Env =>
    ({
      CAUSALLY_ISSUER: issuer,
      CAUSALLY_CLIENT_IDS: CLIENT_IDS.join(','),
      DB: db,
      DELETION_CONSUMER_READY: consumerReady,
    } as unknown as Env);

  const post = (env: Env, body: string) =>
    makeApp(env).request('/api/auth/events', {
      method: 'POST',
      headers: { 'Content-Type': 'application/secevent+jwt' },
      body,
    }, env);

  beforeAll(async () => {
    const access = await generateKeyPair('RS256');
    accessKey = access.privateKey;
    const event = await generateKeyPair('ES256');
    eventKey = event.privateKey;
    otherEventKey = (await generateKeyPair('ES256')).privateKey;
    const accessJwks = JSON.stringify({
      keys: [{ ...(await exportJWK(access.publicKey)), kid: 'access', alg: 'RS256', use: 'sig' }],
    });
    const eventJwks = JSON.stringify({
      keys: [{ ...(await exportJWK(event.publicKey)), kid: 'event', alg: 'ES256', use: 'sig' }],
    });
    server = createServer((req, res) => {
      if (req.url === '/.well-known/openid-configuration') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ issuer: `${issuer}/`, jwks_uri: `${issuer}/.well-known/jwks.json` }));
        return;
      }
      if (req.url === '/.well-known/jwks.json') {
        res.setHeader('Content-Type', 'application/json');
        res.end(accessJwks);
        return;
      }
      if (req.url === '/security-events/jwks.json') {
        res.setHeader('Content-Type', 'application/json');
        res.end(eventJwks);
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  let db: FakeD1;
  let env: Env;
  beforeEach(() => {
    db = new FakeD1();
    env = makeEnv(db);
  });

  it('typ 不是 secevent+jwt：400，零删除', async () => {
    const res = await post(env, await signEvent(eventClaims('user-1'), { typ: 'JWT' }));
    expect(res.status).toBe(400);
    expect(db.statements).toEqual([]);
  });

  it.each(['jellit-other', 'sayit-jellit-handoff', 'gleanit-jellit-reader'])('非第一方受众 %s：400，零删除', async (aud) => {
    const res = await post(env, await signEvent(eventClaims('user-1'), { aud }));
    expect(res.status).toBe(400);
    expect(db.statements).toEqual([]);
  });

  it('旧 PlutoKeating issuer：400，零删除', async () => {
    const res = await post(env, await signEvent(eventClaims('user-1'), { iss: 'https://id.plutokeating.beer/' }));
    expect(res.status).toBe(400);
    expect(db.statements).toEqual([]);
  });

  it('签名不是登记的那把 ES256 公钥：400，零删除', async () => {
    const res = await post(env, await signEvent(eventClaims('user-1'), { key: otherEventKey }));
    expect(res.status).toBe(400);
    expect(db.statements).toEqual([]);
  });

  it('普通访问令牌不能当删除事件：400，零删除', async () => {
    const res = await post(env, await signAccess('user-1'));
    expect(res.status).toBe(400);
    expect(db.statements).toEqual([]);
  });

  it('有效事件：202 后原子写墓碑与持久删除任务（墓碑只存 sha256，任务保留原始 sub 与 jti）', async () => {
    const res = await post(env, await signEvent(eventClaims('user-1', 'event-user-1')));
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ state: 'pending' });

    const hash = sha256('user-1');
    expect(db.rows.has(hash)).toBe(true);
    expect(db.rows.has('user-1')).toBe(false);
    const job = db.pending.get(hash);
    expect(job?.sub).toBe('user-1');
    expect(job?.jti).toBe('event-user-1');
    expect(job?.state).toBe('pending');
    expect(job?.completed_at).toBeNull();
    expect(db.statements).toHaveLength(5);
    expect(db.statements.filter((sql) => sql.includes('INSERT INTO accounts'))).toHaveLength(1);
    expect(db.receipts.get(hash)).toMatchObject({ kind: 'account_purged', version: 1, state: 'scheduled' });
    expect(db.receipts.get(hash)?.deleted_at).toEqual(expect.any(Number));

    const deleted = await makeApp(env).request(
      '/v1/now',
      { headers: { Authorization: `Bearer ${await signAccess('user-1')}` } },
      env,
    );
    expect(deleted.status).toBe(410);
  });

  it('account_purged 已 complete 后重放不降级、不刷新首次删除时间', async () => {
    const event = await signEvent(eventClaims('user-complete', 'event-complete'));
    expect((await post(env, event)).status).toBe(202);
    const hash = sha256('user-complete');
    const scheduled = db.receipts.get(hash)!;
    db.receipts.set(hash, { ...scheduled, state: 'complete' });

    expect((await post(env, event)).status).toBe(202);
    expect(db.receipts.get(hash)).toMatchObject({
      kind: 'account_purged',
      state: 'complete',
      deleted_at: scheduled.deleted_at,
    });
  });

  it('先 user_data_delete 再 account_purged：回执升级 kind 并刷新删除时间', async () => {
    const hash = sha256('user-upgrade');
    db.receipts.set(hash, { deleted_at: 1, kind: 'user_data_delete', version: 1, state: 'complete' });

    const res = await post(env, await signEvent(eventClaims('user-upgrade', 'event-upgrade')));
    expect(res.status).toBe(202);
    const receipt = db.receipts.get(hash);
    expect(receipt?.kind).toBe('account_purged');
    expect(receipt?.deleted_at).toBeGreaterThan(1);
    expect(receipt?.state).toBe('scheduled');
  });

  it('DELETION_CONSUMER_READY 不是 1：任务已持久化但回 503，平台会继续重试', async () => {
    const event = await signEvent(eventClaims('user-6', 'event-not-ready'));
    const res = await post(makeEnv(db, '0'), event);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ detail: 'deletion_not_ready' });

    const hash = sha256('user-6');
    expect(db.rows.has(hash)).toBe(true);
    expect(db.pending.has(hash)).toBe(true);

    // 消费者就绪后的重试才 202；同一事件幂等。
    expect((await post(makeEnv(db, '1'), event)).status).toBe(202);
    expect(db.pending.size).toBe(1);
  });

  it('缺 DELETION_CONSUMER_READY 时默认不 202（生产 wrangler 默认 "0"）', async () => {
    const envWithoutFlag = { ...makeEnv(db), DELETION_CONSUMER_READY: undefined } as Env;
    const res = await post(envWithoutFlag, await signEvent(eventClaims('user-8', 'event-no-flag')));
    expect(res.status).toBe(503);
  });

  it('缺 DB：503 deletion_not_ready，绝不 202/500', async () => {
    const noDb = { CAUSALLY_ISSUER: issuer, CAUSALLY_CLIENT_IDS: CLIENT_IDS.join(',') } as unknown as Env;
    const res = await post(noDb, await signEvent(eventClaims('user-4', 'event-no-db')));
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ detail: 'deletion_not_ready' });
  });

  it('D1 写入失败：503 deletion_not_ready，不谎报 202', async () => {
    db.failNextBatch = true;
    const res = await post(env, await signEvent(eventClaims('user-5', 'event-d1-down')));
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ detail: 'deletion_not_ready' });
  });

  it('batch 第 2 条失败：503 后重试补齐（FakeD1 不回滚，显式记录非原子失败路径）', async () => {
    // 平台文档称 D1 batch 事务性；本用例不证明生产原子性，只证明第二步失败时不谎报成功、
    // 且重放能把缺失的 pending 行补齐。deleted_subs 若已写入，墓碑仍然阻断访问。
    const event = await signEvent(eventClaims('user-10', 'event-partial'));
    db.failOnStatement = 2;
    const first = await post(env, event);
    expect(first.status).toBe(503);
    const hash = sha256('user-10');
    expect(db.rows.has(hash)).toBe(true); // FakeD1 已执行第一条
    expect(db.pending.has(hash)).toBe(false);

    const retry = await post(env, event);
    expect(retry.status).toBe(202);
    expect(db.pending.has(hash)).toBe(true);
  });

  it('消费者删除 pending 行后重放事件：安全重建任务，deleted_subs 仍阻断访问', async () => {
    const event = await signEvent(eventClaims('user-7', 'event-after-purge'));
    expect((await post(env, event)).status).toBe(202);
    const hash = sha256('user-7');
    expect(db.pending.has(hash)).toBe(true);

    // Task 8 消费者完成 DO/R2/D1 清理后删除整行；重放会重建 pending，但墓碑仍在。
    db.pending.delete(hash);
    expect((await post(env, event)).status).toBe(202);
    expect(db.pending.get(hash)?.sub).toBe('user-7');
    expect(db.rows.has(hash)).toBe(true);

    const deleted = await makeApp(env).request(
      '/v1/now',
      { headers: { Authorization: `Bearer ${await signAccess('user-7')}` } },
      env,
    );
    expect(deleted.status).toBe(410);
  });

  it('事件体超过 64 KiB：413，解析前拒绝', async () => {
    const res = await post(env, 'x'.repeat(64 * 1024 + 1));
    expect(res.status).toBe(413);
    expect(db.statements).toEqual([]);
  });

  it('chunked 请求体超过 64 KiB：在缓冲满前取消流并 413', async () => {
    const chunk = new Uint8Array(40 * 1024).fill(0x78);
    let pulls = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        if (pulls <= 3) controller.enqueue(chunk);
        else controller.close();
      },
      cancel() {
        cancelled = true;
      },
    }, { highWaterMark: 0 });
    const request = new Request('http://localhost/api/auth/events', {
      method: 'POST',
      headers: { 'Content-Type': 'application/secevent+jwt' },
      body,
      duplex: 'half',
    } as RequestInit & { duplex: 'half' });

    const res = await makeApp(env).fetch(request, env);
    expect(res.status).toBe(413);
    expect(cancelled).toBe(true);
    expect(pulls).toBe(2);
    expect(db.statements).toEqual([]);
  });

  it('生产回调路径是 /api/auth/events，旧路径不挂载', async () => {
    const old = await makeApp(env).request('/auth/events', {
      method: 'POST',
      headers: { 'Content-Type': 'application/secevent+jwt' },
      body: await signEvent(eventClaims('user-3')),
    }, env);
    expect(old.status).toBe(404);
  });

  it('wrangler 让 Worker 先处理 /api/*，关闭 workers.dev，并绑定 D1 jellit', () => {
    const toml = readFileSync('wrangler.toml', 'utf8');
    expect(toml).toMatch(/run_worker_first = \[[^\]]*"\/api\/\*"/);
    expect(toml).toMatch(/workers_dev = false/);
    expect(toml).toMatch(/binding = "DB"/);
    expect(toml).toMatch(/database_name = "jellit"/);
    expect(toml).toMatch(/database_id = "b10ec3ef-af2a-40cf-b3b6-22333e30abfb"/);
    expect(toml).toMatch(/ALLOWED_HOSTS = "jnify\.plutokeating\.beer,jellit\.plutokeating\.beer"/);
    expect(toml).toMatch(/DELETION_CONSUMER_READY = "0"/);
  });

  it('同一事件重放：仍 202，只留一条删除标记和一条任务', async () => {
    const event = await signEvent(eventClaims('user-2', 'event-replay'));
    expect((await post(env, event)).status).toBe(202);
    expect((await post(env, event)).status).toBe(202);
    const firstReceipt = db.receipts.get(sha256('user-2'));
    expect((await post(env, event)).status).toBe(202);
    expect(db.rows.size).toBe(1);
    expect(db.rows.has(sha256('user-2'))).toBe(true);
    expect(db.pending.size).toBe(1);
    expect(db.pending.get(sha256('user-2'))?.jti).toBe('event-replay');
    // account-purged 重放保留第一次删除时间，不因重复推送刷新。
    expect(db.receipts.get(sha256('user-2'))?.deleted_at).toBe(firstReceipt?.deleted_at);
  });
});
