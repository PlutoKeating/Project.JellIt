// 内存 R2 门面：只实现 storage/r2.ts 用到的 put/get/delete。
// list() 故意不存在，防止实现偷偷按前缀枚举桶。
import type { R2BucketLike } from '../../src/storage/r2';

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
