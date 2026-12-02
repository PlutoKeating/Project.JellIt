// Task 5 边界：请求路径不再使用旧 Node 数据服务（jnify-data/PostgREST），
// 统一由 Worker 的 USER_HUB（每用户 DO）承载。这里用源码断言钉住文件边界。
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeApp } from '../src/app';
import { createSessionToken } from '../src/lib/admin-auth';
import { LEGACY_ADMIN_ROUTES, LEGACY_BACKFILL_ROUTE } from '../src/routes/admin';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p: string) => readFileSync(resolve(root, p), 'utf8');

const TASK5_SOURCES = [
  'src/app.ts',
  'src/routes/items.ts',
  'src/routes/now.ts',
  'src/routes/me.ts',
  'src/routes/guardrails.ts',
  'src/routes/signals.ts',
  'src/routes/rhythm.ts',
  'src/routes/jennifer.ts',
  'src/routes/llm.ts',
  'src/routes/metrics.ts',
  'src/routes/geo.ts',
  'src/services/agent.ts',
  'src/services/memory.ts',
  'src/services/rhythm.ts',
  'src/services/agent-docs.ts',
  'src/services/orchestrator.ts',
  'src/services/context.ts',
  'src/lib/config-store.ts',
];

const LEGACY_PATTERNS: [name: string, pattern: RegExp][] = [
  ['rest/v1', /rest\/v1/],
  ['JNIFY_DATA', /JNIFY_DATA/],
  ['makeDb', /\bmakeDb\b/],
  ['ensureUser', /\bensureUser\b/],
  ['PostgREST helpers', /\brest(Get|Insert|Update|Delete|Rpc)\b/],
  ['c.get(db)', /c\.get\(['"]db['"]\)/],
];

describe('旧数据服务边界', () => {
  it.each(TASK5_SOURCES)('%s 不引用旧 Node 数据服务', (file) => {
    const src = read(file);
    for (const [name, pattern] of LEGACY_PATTERNS) {
      expect(pattern.test(src), `${file} 仍含 ${name}`).toBe(false);
    }
  });

  it('app.ts 只从 USER_HUB 取每用户实例', () => {
    const src = read('src/app.ts');
    expect(src).toContain('USER_HUB');
    expect(src).toMatch(/idFromName/);
    expect(src).toContain("app.use('/v1/*', requireAuth)");
    expect(src).not.toContain("from './db'");
  });

  it('挂载 /api、/v1、/admin、/health 与附件/导出路由', () => {
    const src = read('src/app.ts');
    expect(src).toContain("app.route('/', health)");
    expect(src).toContain("app.route('/', authEvents)");
    expect(src).toContain("app.route('/v1/attachments', attachments)");
    expect(src).toContain("app.route('/v1/me', accountExport)");
    expect(src).toContain("app.route('/admin', admin)");
  });

  it('/auth/verify 仍由 Pages 静态页处理，Worker 不注册', async () => {
    const env = { APP_ENV: 'development' } as never;
    const res = await makeApp(env).request('/auth/verify');
    expect(res.status).toBe(404);
  });

  it('admin.ts 只保留两个命名看板 + 一个一次性迁移端点（Task 6 删除）', () => {
    const src = read('src/routes/admin.ts');
    expect(LEGACY_ADMIN_ROUTES).toEqual(['/api/metrics/closure', '/api/costs']);
    expect(LEGACY_BACKFILL_ROUTE).toBe('/api/config/backfill');
    // 两个看板各一次 restGet；迁移端点只把 c.get('db') 交给 lib/legacy-config.ts。
    expect(src.match(/\brestGet\s*[<(]/g) ?? []).toHaveLength(2);
    expect(src.match(/\bmakeDb\s*\(/g) ?? []).toHaveLength(1);
    expect(src.match(/c\.get\(['"]db['"]\)/g) ?? []).toHaveLength(3);
    expect(read('src/lib/legacy-config.ts')).toContain("'system_config'");
    for (const route of LEGACY_ADMIN_ROUTES) {
      expect(src).toContain(`admin.get('${route}'`);
    }
    expect(src).toContain(`admin.post(LEGACY_BACKFILL_ROUTE`);
    expect(src).toContain('LEGACY（Task 6 删除）');
  });

  it('旧数据服务未配置时两个看板路由都 503，而不是回退到 DO', async () => {
    const env = { APP_ENV: 'development', SESSION_SECRET: 'test-secret' } as never;
    const cookie = `jnify_admin=${await createSessionToken('test-secret', 'admin')}`;
    const app = makeApp(env);
    for (const route of LEGACY_ADMIN_ROUTES) {
      const res = await app.request(`/admin${route}`, { headers: { Cookie: cookie } }, env);
      expect(res.status, route).toBe(503);
      expect(await res.json()).toEqual({ detail: 'data service not configured' });
    }
    const backfill = await app.request(`/admin${LEGACY_BACKFILL_ROUTE}`, {
      method: 'POST',
      headers: { Cookie: cookie },
    }, env);
    expect(backfill.status).toBe(503);
  });
});
