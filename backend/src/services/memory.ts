import type { UserData } from '../store/user-data';
import type { MemoryRecord } from '../store/user-store';

export const MEMORY_TYPES = ['preference', 'fact', 'event', 'lesson'] as const;
export type MemoryType = (typeof MEMORY_TYPES)[number];

export type AgentMemory = MemoryRecord;

export async function listMemories(
  hub: UserData,
  filter: { type?: string; key?: string; scope?: string } = {},
): Promise<AgentMemory[]> {
  return hub.listMemories(filter);
}

export async function upsertMemory(
  hub: UserData,
  input: {
    key?: string | null;
    memory_type?: string;
    content: string;
    scope?: string;
    salience?: { level?: number } | null;
    expires_at?: string | null;
  },
): Promise<AgentMemory> {
  return hub.upsertMemory(input);
}

export async function deleteMemory(
  hub: UserData,
  target: { id?: string; key?: string },
): Promise<AgentMemory | null> {
  return hub.deleteMemory(target);
}

/** 把用户的结构化记忆编译为「用户记忆文档」（新会话注入 system prompt）。 */
export async function buildUserMemoryDoc(hub: UserData): Promise<string> {
  const rows = await listMemories(hub);
  if (!rows.length) return '';
  const byType: Record<string, AgentMemory[]> = { preference: [], fact: [], event: [], lesson: [] };
  for (const r of rows) {
    if (r.expires_at && new Date(r.expires_at).getTime() < Date.now()) continue;
    const t = MEMORY_TYPES.includes(r.memory_type as MemoryType) ? r.memory_type : 'fact';
    (byType[t] ?? (byType[t] = [])).push(r);
  }
  const typeLabel: Record<string, string> = {
    preference: '偏好',
    fact: '事实',
    event: '事件',
    lesson: '经验',
  };
  const out: string[] = ['## Jennifer 对您的了解'];
  for (const t of ['preference', 'fact', 'event', 'lesson'] as const) {
    const list = byType[t];
    if (!list.length) continue;
    out.push(`### ${typeLabel[t]}`);
    for (const m of list.slice(0, 50)) {
      const prefix = m.scope && m.scope !== 'global' ? `（${m.scope}）` : '';
      out.push(`- ${m.content}${prefix}`);
    }
  }
  return out.join('\n');
}
