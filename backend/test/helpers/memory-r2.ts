// 内存 R2 门面：只实现 storage/r2.ts 用到的 put/get/delete。
// list() 故意不存在，防止实现偷偷按前缀枚举桶。
import type { R2BucketLike } from '../../src/storage/r2';

/** 删除被 gate 挡住的内存桶，用来制造“删除进行中”的窗口。 */
export class GatedBucket implements R2BucketLike {
  private releaseDelete!: () => void;
  private markStarted!: () => void;
  readonly deleteStarted: Promise<void>;
  readonly deleteGate: Promise<void>;

  constructor(readonly inner: MemoryBucket = new MemoryBucket()) {
    this.deleteStarted = new Promise((resolve) => {
      this.markStarted = resolve;
    });
    this.deleteGate = new Promise((resolve) => {
      this.releaseDelete = resolve;
    });
  }

  async put(key: string, value: Uint8Array | ArrayBuffer, options?: { httpMetadata?: { contentType?: string } }) {
    return this.inner.put(key, value, options);
  }

  async get(key: string) {
    return this.inner.get(key);
  }

  async delete(key: string | string[]): Promise<void> {
    this.markStarted();
    await this.deleteGate;
    await this.inner.delete(key);
  }

  release(): void {
    this.releaseDelete();
  }
}

/** 删除总是失败的内存桶，用来模拟 R2 运营故障。 */
export class FailingDeleteBucket implements R2BucketLike {
  constructor(readonly inner: MemoryBucket = new MemoryBucket()) {}

  async put(key: string, value: Uint8Array | ArrayBuffer, options?: { httpMetadata?: { contentType?: string } }) {
    return this.inner.put(key, value, options);
  }

  async get(key: string) {
    return this.inner.get(key);
  }

  async delete(): Promise<void> {
    throw new Error('r2 delete failed');
  }
}

export class MemoryBucket implements R2BucketLike {
  readonly objects = new Map<string, { body: Uint8Array; contentType: string }>();

  async put(
    key: string,
    value: Uint8Array | ArrayBuffer,
    options?: { httpMetadata?: { contentType?: string } },
  ): Promise<unknown> {
    const bytes = value instanceof Uint8Array ? new Uint8Array(value) : new Uint8Array(value);
    this.objects.set(key, {
      body: bytes,
      contentType: options?.httpMetadata?.contentType ?? 'application/octet-stream',
    });
    return {};
  }

  async get(key: string) {
    const stored = this.objects.get(key);
    if (!stored) return null;
    return {
      size: stored.body.byteLength,
      httpMetadata: { contentType: stored.contentType },
      arrayBuffer: async () => stored.body.slice().buffer as ArrayBuffer,
    };
  }

  async delete(key: string | string[]): Promise<void> {
    for (const item of Array.isArray(key) ? key : [key]) this.objects.delete(item);
  }
}
