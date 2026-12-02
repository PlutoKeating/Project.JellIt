// 进程内 UserHub 替身：直接驱动真实 UserStore（node:sqlite），
// 把同步方法包成 Promise，用来在不启动 Miniflare/DO 的情况下验证路由与 store 接线。
import type { UserData } from '../../src/store/user-data';
import { UserStore } from '../../src/store/user-store';
import { openNodeStorage } from './node-storage';

export interface LocalHubBinding {
  idFromName(name: string): string;
  get(id: string): UserData;
}

export function createLocalHubBinding(): {
  binding: LocalHubBinding;
  hubFor(sub: string): UserData;
  close(): void;
} {
  const closers: (() => void)[] = [];
  const hubs = new Map<string, UserData>();

  const create = (sub: string): UserData => {
    const { db, storage } = openNodeStorage();
    closers.push(() => db.close());
    const store = new UserStore(storage);
    const hub = new Proxy(store, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => Promise.resolve(value.apply(target, args));
      },
    }) as unknown as UserData;
    hubs.set(sub, hub);
    return hub;
  };

  return {
    binding: {
      idFromName: (name: string) => name,
      get: (id: string) => hubs.get(id) ?? create(id),
    },
    hubFor: (sub: string) => hubs.get(sub) ?? create(sub),
    close: () => {
      for (const close of closers) close();
      closers.length = 0;
      hubs.clear();
    },
  };
}
