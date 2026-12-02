// 事件幂等内容指纹：完整信封上的确定性 SHA-256，而不是方法字段的子集。
import { describe, expect, it } from 'vitest';
import { canonical, hashEventEnvelope, sha256Hex, type BehaviorEventSpec } from '../src/do/tx';

function envelope(overrides: Partial<BehaviorEventSpec> = {}): BehaviorEventSpec {
  return {
    eventId: 'evt-1',
    aggregateType: 'item',
    aggregateId: 'item-1',
    kind: 'item.created',
    authority: 'user_behavior',
    source: { type: 'calendar', objectId: 'cal-1', revision: 1 },
    scope: { fields: ['title'], purpose: 'behavior_evidence' },
    payload: { item_id: 'item-1', category: 'bill' },
    content: { rawText: '月底还信用卡', title: '月底还信用卡' },
    tombstone: false,
    ...overrides,
  };
}

describe('SHA-256 event digest', () => {
  it('matches the known SHA-256 vector for abc', () => {
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });

  it('keeps canonical serialization independent of object key order', () => {
    expect(canonical({ b: 2, a: 1 })).toBe(canonical({ a: 1, b: 2 }));
  });

  it('hashes the full envelope deterministically', () => {
    const first = hashEventEnvelope(envelope());
    const second = hashEventEnvelope(envelope());
    expect(first).toBe(second);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
  });

  it('changes with aggregate ID, authority, source, payload, content and tombstone', () => {
    const base = hashEventEnvelope(envelope());
    expect(hashEventEnvelope(envelope({ aggregateId: 'item-2' }))).not.toBe(base);
    expect(hashEventEnvelope(envelope({ authority: 'system_fact' }))).not.toBe(base);
    expect(hashEventEnvelope(envelope({ source: { type: 'email', objectId: 'cal-1', revision: 1 } }))).not.toBe(base);
    expect(hashEventEnvelope(envelope({ payload: { item_id: 'item-1', category: 'life' } }))).not.toBe(base);
    expect(hashEventEnvelope(envelope({ content: { rawText: '交水费', title: '交水费' } }))).not.toBe(base);
    expect(hashEventEnvelope(envelope({ tombstone: true, payload: null, content: null }))).not.toBe(base);
  });
});
