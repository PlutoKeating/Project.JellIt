// 只实现 admin_config 的 D1 门面，用于单测 config-store / agent-docs。
// 生产走真实 D1；这里不引入 Miniflare，也不访问旧 Node 数据服务。
export class MemoryConfigDb {
  readonly rows = new Map<string, { value: string; version: number }>();

  seed(key: string, value: unknown): void {
    this.rows.set(key, { value: JSON.stringify(value), version: 1 });
  }

  prepare(sql: string) {
    const self = this;
    return {
      async first<T = Record<string, unknown>>(): Promise<T | null> {
        return null;
      },
      async run(): Promise<{ success: true; meta: { changes: number } }> {
        return { success: true, meta: { changes: 0 } };
      },
      bind(...args: unknown[]) {
        return {
          async first<T = Record<string, unknown>>(): Promise<T | null> {
            const key = String(args[0]);
            const row = self.rows.get(key);
            if (!row) return null;
            if (/SELECT value, version/i.test(sql)) return { ...row } as T;
            if (/SELECT version/i.test(sql)) return { version: row.version } as T;
            return null;
          },
          async run(): Promise<{ success: true; meta: { changes: number } }> {
            const key = String(args[0]);
            if (/INSERT INTO admin_config/i.test(sql)) {
              const value = String(args[1]);
              const existing = self.rows.get(key);
              self.rows.set(key, { value, version: (existing?.version ?? 0) + 1 });
            }
            return { success: true, meta: { changes: 1 } };
          },
        };
      },
    };
  }
}
