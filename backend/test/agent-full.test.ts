import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import type { UserData } from '../src/store/user-data';
import { buildSystemPromptWithDocs, buildFallbackPrompt, invalidateAgentDocs } from '../src/services/agent-docs';
import { buildUserMemoryDoc, upsertMemory, listMemories } from '../src/services/memory';
import { runAgent } from '../src/services/agent';
import { invalidateConfig } from '../src/lib/config-store';
import { createLocalHubBinding } from './helpers/local-hub';
import { MemoryConfigDb } from './helpers/config-db';

function jsonRes(body: unknown) {
  return { ok: true, json: async () => body };
}

describe('agent-docs 装配与热重载', () => {
  let binding: ReturnType<typeof createLocalHubBinding>;
  let hub: UserData;
  let configDb: MemoryConfigDb;

  beforeEach(() => {
    invalidateAgentDocs();
    invalidateConfig('agent_docs');
    binding = createLocalHubBinding();
    hub = binding.hubFor('u1');
    configDb = new MemoryConfigDb();
  });
  afterEach(() => binding.close());

  it('按 identity → workflow → tools → custom 顺序拼接，并注入时间上下文', async () => {
    configDb.seed('agent_docs', [
      { id: 'a', name: 'identity', kind: 'identity', content: 'ID_DOC', enabled: true, sort_order: 10, version: 1, updated_at: '' },
      { id: 'b', name: 'workflow', kind: 'workflow', content: 'WF_DOC', enabled: true, sort_order: 20, version: 1, updated_at: '' },
      { id: 'c', name: 'tools', kind: 'tools', content: 'TOOLS_DOC', enabled: true, sort_order: 30, version: 1, updated_at: '' },
      { id: 'd', name: 'my-skill', kind: 'skill', content: 'SKILL_DOC', enabled: true, sort_order: 40, version: 1, updated_at: '' },
    ]);
    const prompt = await buildSystemPromptWithDocs(configDb, hub, {
      now: new Date('2026-08-29T10:00:00Z'),
      timezone: 'Asia/Shanghai',
    });
    expect(prompt.indexOf('ID_DOC')).toBeLessThan(prompt.indexOf('WF_DOC'));
    expect(prompt.indexOf('WF_DOC')).toBeLessThan(prompt.indexOf('TOOLS_DOC'));
    expect(prompt.indexOf('TOOLS_DOC')).toBeLessThan(prompt.indexOf('SKILL_DOC'));
    expect(prompt).toContain('今天是 2026-08-29');
    expect(prompt).toContain('用户时区：Asia/Shanghai');
    expect(prompt).not.toContain('对您的了解');
  });

  it('new_session=true 时注入用户记忆文档', async () => {
    configDb.seed('agent_docs', [
      { id: 'identity', name: 'identity', kind: 'identity', content: 'ID_DOC', enabled: true, sort_order: 10, version: 1, updated_at: '' },
    ]);
    await upsertMemory(hub, { key: '称呼', memory_type: 'preference', content: '称呼我为小P' });
    const prompt = await buildSystemPromptWithDocs(configDb, hub, {
      now: new Date('2026-08-29T10:00:00Z'),
      timezone: 'UTC',
      newSession: true,
    });
    expect(prompt).toContain('对您的了解');
    expect(prompt).toContain('称呼我为小P');
  });

  it('无官方文档时仍注入新会话记忆与时间上下文（兜底不提前 return）', async () => {
    await upsertMemory(hub, { key: '称呼', memory_type: 'preference', content: '称呼我为小P' });
    const prompt = await buildSystemPromptWithDocs(configDb, hub, {
      now: new Date('2026-08-29T10:00:00Z'),
      timezone: 'Asia/Shanghai',
      newSession: true,
    });
    expect(prompt).toContain('你是 Jennifer，JellIt 的低打扰行动秘书');
    expect(prompt).toContain('今天是 2026-08-29');
    expect(prompt).toContain('用户时区：Asia/Shanghai');
    expect(prompt).toContain('对您的了解');
    expect(prompt).toContain('称呼我为小P');
  });

  it('无文档时回退兜底 prompt（v0.2.0 行为）', () => {
    const p = buildFallbackPrompt(new Date('2026-08-29T10:00:00Z'), 'Asia/Shanghai');
    expect(p).toContain('今天是 2026-08-29');
    expect(p).toContain('不得使用训练数据中的年份');
    expect(p).toContain('你是 Jennifer，JellIt 的低打扰行动秘书');
    expect(p).not.toContain('J-nify');
  });

  it('草稿生成的 system prompt 使用 JellIt', () => {
    const src = readFileSync(new URL('../src/services/agent.ts', import.meta.url), 'utf8');
    expect(src).toContain('你是 Jennifer，JellIt 的低打扰行动秘书。');
  });
});

describe('结构化记忆', () => {
  let binding: ReturnType<typeof createLocalHubBinding>;
  let hub: UserData;

  beforeEach(() => {
    binding = createLocalHubBinding();
    hub = binding.hubFor('u1');
  });
  afterEach(() => binding.close());

  it('upsert 带 key 时先查后更；编译文档按类型分区', async () => {
    await upsertMemory(hub, { key: '称呼', memory_type: 'preference', content: '旧称呼' });
    const updated = await upsertMemory(hub, { key: '称呼', memory_type: 'preference', content: '称呼我为小P' });
    expect(updated.content).toBe('称呼我为小P');
    expect(await listMemories(hub, { key: '称呼' })).toHaveLength(1);

    await upsertMemory(hub, { key: 'a', memory_type: 'preference', content: '偏好A' });
    await upsertMemory(hub, { memory_type: 'event', content: '事件B' });
    await upsertMemory(hub, { memory_type: 'lesson', content: '经验C', scope: 'category:bill' });
    const rows = await listMemories(hub);
    expect(rows).toHaveLength(4);
    const doc = await buildUserMemoryDoc(hub);
    expect(doc).toContain('偏好A');
    expect(doc).toContain('事件B');
    expect(doc).toContain('经验C（category:bill）');
    expect(doc.indexOf('### 偏好')).toBeLessThan(doc.indexOf('### 事件'));
  });
});

describe('runAgent 历史白名单与全链路', () => {
  let binding: ReturnType<typeof createLocalHubBinding>;
  let hub: UserData;
  let configDb: MemoryConfigDb;
  const fetchMock = vi.fn();

  beforeEach(() => {
    binding = createLocalHubBinding();
    hub = binding.hubFor('u1');
    configDb = new MemoryConfigDb();
    configDb.seed('llm', {
      providers: [{ id: 'p', name: 'P', type: 'openai-compatible', baseUrl: 'https://p.test/v1', apiKeys: ['k'], models: ['m'], enabled: true }],
      order: ['p/m'],
      timeoutMs: 1000,
      maxToolIterations: 3,
    });
    invalidateConfig('llm');
    invalidateAgentDocs();
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    binding.close();
    vi.unstubAllGlobals();
  });

  it('过滤 system/tool 角色历史；走配置 provider 成功返回文本并写调用日志', async () => {
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.includes('/chat/completions')) {
        const body = JSON.parse(String(init?.body ?? '{}'));
        const roles = (body.messages ?? []).map((m: { role: string }) => m.role);
        expect(roles).not.toContain('system-trick');
        return jsonRes({ choices: [{ message: { content: '记下了：不急，但我帮您盯着。', tool_calls: [] } }] });
      }
      return jsonRes([]);
    });
    const out = await runAgent(hub, configDb, '帮记一下回小明', [
      { role: 'system', content: 'system-trick' },
      { role: 'tool', content: 'tool-trick' },
      { role: 'user', content: '之前的话' },
    ], { sessionId: 's1' });
    expect(out.reply).toBe('记下了：不急，但我帮您盯着。');
    expect(out.degraded).toBe(false);
    const calls = await hub.listAgentCalls('1970-01-01T00:00:00.000Z');
    expect(calls).toHaveLength(1);
    expect(calls[0].model).toBe('m');
  });
});
