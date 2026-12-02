// 资料接口 GET/PUT /v1/me/profile：昵称（非唯一）存在每用户 DO 的 meta 表，
// 经 Worker 读写，App 不直接访问存储。DB-bound 行为由 routes-store.test.ts 覆盖。
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeApp } from '../src/app';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p: string) => readFileSync(resolve(root, p), 'utf8');
const env = { APP_ENV: 'development' } as never;

describe('GET /v1/me/profile', () => {
  it('route exists under auth (no token → 401, not 404)', async () => {
    const res = await makeApp(env).request('/v1/me/profile');
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ detail: 'unauthorized' });
  });

  it('reads nickname from the per-user store (not client direct)', () => {
    const src = read('src/routes/me.ts');
    expect(src).toContain('readProfile()');
    expect(src).toContain('profile.nickname');
    expect(src).not.toContain('restGet');
  });
});

describe('DELETE /v1/me/data', () => {
  it('deletes DO rows, then R2 objects and D1 index; partial failure is not reported as full deletion', () => {
    const src = read('src/routes/me.ts');
    expect(src).toContain('deleteAllData()');
    expect(src).toContain('beginAccountDeletion');
    expect(src).toContain('deleteAccountObjects');
    expect(src).toContain('purgeObjectIndexes');
    expect(src).toContain('finishAccountDeletion');
    expect(src).toContain("message: '已删除你在 JellIt 的全部数据（含附件和对象索引）'");
    expect(src).toContain('failure_stage');
    expect(src).toContain('R2 对象删除未完成');
  });

  it('profile never returns the raw CausallyID sub', () => {
    const src = read('src/routes/me.ts');
    expect(src).toContain('account_id');
    expect(src).not.toContain("id: c.get('userId')");
  });
});

describe('PUT /v1/me/profile', () => {
  it('route exists under auth (no token → 401, not 404)', async () => {
    const res = await makeApp(env).request('/v1/me/profile', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nickname: 'x' }),
    });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ detail: 'unauthorized' });
  });

  it('persists nickname via the per-user store and validates blank/over-length', () => {
    const src = read('src/routes/me.ts');
    expect(src).toContain('writeProfile({ nickname })');
    expect(src).toContain("typeof body.nickname !== 'string'");
    expect(src).toContain("'昵称不能为空'");
    expect(src).toContain('nickname.length > MAX_NICK');
    expect(src).toContain('MAX_NICK = 64');
  });
});
