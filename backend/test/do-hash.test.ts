// 事件幂等内容指纹：必须是确定性 SHA-256，而不是弱分布的自定义哈希。
import { describe, expect, it } from 'vitest';
import { canonical, hashContent } from '../src/do/tx';

describe('hashContent', () => {
  it('is deterministic for canonical content', () => {
    const a = hashContent({ kind: 'item.created', rawText: '月底还信用卡', category: 'bill' });
    const b = hashContent({ category: 'bill', rawText: '月底还信用卡', kind: 'item.created' });
    expect(a).toBe(b);
  });

  it('changes when one character changes', () => {
    const before = hashContent({ kind: 'item.updated', title: '交水费' });
    const after = hashContent({ kind: 'item.updated', title: '交电费' });
    expect(after).not.toBe(before);
  });

  it('stores a 64-character hexadecimal SHA-256 digest', () => {
    const digest = hashContent({ kind: 'item.deleted', itemId: 'item-1' });
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
  });

  it('keeps canonical serialization independent of object key order', () => {
    expect(canonical({ b: 2, a: 1 })).toBe(canonical({ a: 1, b: 2 }));
  });
});
