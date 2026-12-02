// Task 5/6 边界：请求路径不再使用旧 Node 数据服务（jnify-data/PostgREST），
// 统一由 Worker 的 USER_HUB（每用户 DO）+ D1 + R2 承载。
// Task 6 冻结 data/ 后，backend/src 里只允许一个命名例外：退役前的一次性配置回填。
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeApp } from '../src/app';
import { createSessionToken } from '../src/lib/admin-auth';
import { LEGACY_BACKFILL_ROUTE } from '../src/routes/admin';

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

/** src/ 下所有 .ts 的相对路径（posix），用于精确钉住旧依赖文件集合。 */
function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(resolve(root, dir))) {
    const path = resolve(root, dir, name);
    if (statSync(path).isDirectory()) out.push(...walk(`${dir}/${name}`));
    else if (name.endsWith('.ts')) out.push(`${dir}/${name}`);
  }
  return out.sort();
}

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

  it('/auth/verify 由 Worker 的静态资源处理，Worker 路由不注册', async () => {
    const env = { APP_ENV: 'development' } as never;
    const res = await makeApp(env).request('/auth/verify');
    expect(res.status).toBe(404);
  });

  it('admin.ts 只剩一个命名旧例外：一次性配置回填', () => {
    const src = read('src/routes/admin.ts');
    expect(LEGACY_BACKFILL_ROUTE).toBe('/api/config/backfill');
    expect(src).toContain('admin.use(LEGACY_BACKFILL_ROUTE');
    expect(src).toContain('admin.post(LEGACY_BACKFILL_ROUTE');
    expect(src).not.toContain('/api/metrics/closure');
    expect(src).not.toContain('/api/costs');

    // 旧看板的 restGet 已删除；makeDb 只在回填中间件里调用一次，旧库句柄只在回填路由读取。
    expect(src.match(/\brestGet\b/g) ?? []).toHaveLength(0);
    expect(src.match(/\bmakeDb\s*\(/g) ?? []).toHaveLength(1);
    expect(src.match(/c\.get\(['"]db['"]\)/g) ?? []).toHaveLength(1);
    expect(src.match(/c\.env\.JNIFY_DATA_URL/g) ?? []).toHaveLength(3);
    expect(src.match(/c\.env\.JNIFY_DATA_KEY/g) ?? []).toHaveLength(3);
    expect(read('src/lib/legacy-config.ts')).toContain("'system_config'");
  });

  it('backend/src 里引用旧库的只有回填链路（4 个文件）', () => {
    const hit = walk('src').filter((file) => /JNIFY_DATA|\bmakeDb\b|\brest(Get|Insert|Update|Delete|Rpc)\b|rest\/v1/.test(read(file)));
    expect(hit).toEqual([
      'src/config.ts',
      'src/db/index.ts',
      'src/lib/legacy-config.ts',
      'src/routes/admin.ts',
    ]);
  });

  it('PostgREST 客户端只存在于 db/ 与 legacy-config', () => {
    const postgrest = walk('src').filter((file) => /\brest(Get|Insert|Update|Delete|Rpc)\b|rest\/v1/.test(read(file)));
    expect(postgrest).toEqual(['src/db/index.ts', 'src/lib/legacy-config.ts']);
  });

  it('/v1 与业务服务没有任何旧库引用', () => {
    const v1 = [
      ...walk('src/routes').filter((file) => !file.endsWith('src/routes/admin.ts')),
      ...walk('src/services'),
    ];
    for (const file of v1) {
      const src = read(file);
      for (const [name, pattern] of LEGACY_PATTERNS) {
        expect(pattern.test(src), `${file} 仍含 ${name}`).toBe(false);
      }
    }
  });

  it('旧看板端点已删除并返回 404，回填在未配置旧库时 503', async () => {
    const env = { APP_ENV: 'development', SESSION_SECRET: 'test-secret' } as never;
    const cookie = `jnify_admin=${await createSessionToken('test-secret', 'admin')}`;
    const app = makeApp(env);
    for (const route of ['/api/metrics/closure', '/api/costs']) {
      const res = await app.request(`/admin${route}`, { headers: { Cookie: cookie } }, env);
      expect(res.status, route).toBe(404);
      expect(await res.json()).toEqual({ detail: 'not found' });
    }
    const backfill = await app.request(`/admin${LEGACY_BACKFILL_ROUTE}`, {
      method: 'POST',
      headers: { Cookie: cookie },
    }, env);
    expect(backfill.status).toBe(503);
  });

  it('GitHub Actions 只保留 CI、App tag 发布与冒烟，不向 Worker 部署或写入', () => {
    const dir = '../.github/workflows';
    const names = readdirSync(resolve(root, dir)).filter(n => /\.ya?ml$/i.test(n)).sort();
    expect(names).toEqual(['ci.yml', 'release-frontend.yml', 'smoke-production.yml']);
    for (const name of names) {
      const workflow = read(`${dir}/${name}`).replace(/^\s*#.*$/gm, '');
      expect(workflow, name).not.toMatch(/wrangler|CLOUDFLARE_|d1 migrations|npm (?:run )?deploy|start\.sh|docker\s+compose|npm\s+run\s+dev/i);
    }
    expect(read(`${dir}/release-frontend.yml`)).toMatch(/^on:\n  push:\n    tags:\n      - 'v\*'\n\s*\npermissions:/m);
    expect(read(`${dir}/smoke-production.yml`)).not.toMatch(/^  (push|workflow_run|workflow_call):/m);
  });

  it('Builds 仅打包显式配置的无域 jellit-api，不迁移远端数据', () => {
    const cfg = JSON.parse(read('wrangler.jellit-api.jsonc'));
    expect(cfg).toMatchObject({ name: 'jellit-api', workers_dev: false, preview_urls: false, triggers: { crons: [] } });
    for (const key of ['route', 'routes', 'env', 'assets']) expect(cfg).not.toHaveProperty(key);
    expect(Object.keys(cfg.vars)).not.toContain('SESSION_SECRET');
    const scripts = JSON.parse(read('package.json')).scripts;
    expect(scripts).not.toHaveProperty('deploy'); // No fallback to the legacy wrangler.toml.
    expect(scripts['build:jellit-api']).toBe('node scripts/check-jellit-api-config.mjs && npm run typecheck && wrangler deploy --config wrangler.jellit-api.jsonc --dry-run --outdir dist/jellit-api');
    expect(scripts['test:jellit-api']).toBe('npm run build:jellit-api && node scripts/check-jellit-api.mjs');
    for (const cmd of ['preinstall', 'install', 'postinstall', 'prepare', 'pretest:jellit-api', 'posttest:jellit-api', 'prebuild:jellit-api', 'postbuild:jellit-api']) expect(scripts).not.toHaveProperty(cmd);
    expect(read('../docs/devops/jellit-api-builds.md')).toContain('`npx --no-install wrangler deploy --config wrangler.jellit-api.jsonc`');
  });

  it('data/ 冻结只读，示例配置不再带 JNIFY_DATA 请求路径', () => {
    expect(read('../data/LEGACY.md')).toContain('冻结只读');
    expect(read('../data/LEGACY.md')).toContain('先回填');
    const devVars = read('.dev.vars.example');
    expect(devVars.split('\n').filter((line) => /^\s*JNIFY_DATA/.test(line))).toEqual([]);
    const wrangler = read('wrangler.toml');
    expect(wrangler).toMatch(/^\[assets\]/m);
    expect(wrangler).not.toMatch(/^JNIFY_DATA/m);
  });
});
