import { defineConfig } from 'vitest/config';

// 默认单测跑在 Node 里（node:sqlite 门面）。真实 workerd/DO/D1/R2 测试在
// vitest.workers.config.ts 下单独运行，避免被默认 include 误跑。
export default defineConfig({
  test: {
    exclude: ['test/workers/**', '**/node_modules/**', '**/dist/**'],
  },
});
