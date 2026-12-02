// 真实 Workers 运行时测试：Miniflare/workerd + 真实 Durable Object / D1 / R2。
// 与默认 vitest 配置分开：默认测试用 node:sqlite 门面，这里必须跑在 workerd 里。
// 运行：npx vitest run --config vitest.workers.config.ts
import { defineConfig } from 'vitest/config';
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-pool-workers';

const migrations = await readD1Migrations('./migrations');

export default defineConfig({
  plugins: [
    cloudflareTest({
      main: './src/index.ts',
      wrangler: { configPath: './wrangler.toml' },
      miniflare: {
        bindings: {
          TEST_MIGRATIONS: migrations,
          // 与 test/workers/real-runtime.test.ts 的测试 issuer 保持一致，供 SELF 入口使用。
          CAUSALLY_ISSUER: 'https://causally.test',
          CAUSALLY_CLIENT_IDS: 'jellit-app,jellit-web',
          APP_ENV: 'production',
          ALLOWED_HOSTS: 'jellit.plutokeating.beer',
          CORS_ORIGINS: 'https://jellit.plutokeating.beer',
        },
      },
    }),
  ],
  test: {
    include: ['test/workers/**/*.test.ts'],
    setupFiles: ['./test/workers/setup.ts'],
    testTimeout: 30_000,
  },
});
