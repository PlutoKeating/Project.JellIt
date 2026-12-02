import { getConfig, putConfig, type ConfigDb } from '../lib/config-store';
import type { UserData } from '../store/user-data';
import { buildUserMemoryDoc } from './memory';

export interface AgentDoc {
  id: string;
  name: string;
  kind: string;
  content: string;
  enabled: boolean;
  sort_order: number;
  version: number;
  updated_at: string;
}

interface CachedDocs {
  at: number;
  docs: AgentDoc[];
}

const CACHE_TTL_MS = 15_000;
let cache: CachedDocs | null = null;

/** admin 保存文档后显式失效，下一次请求立即重建 prompt（保存即热重载）。 */
export function invalidateAgentDocs(): void {
  cache = null;
}

export async function listAgentDocs(db: ConfigDb | undefined): Promise<AgentDoc[]> {
  if (cache && Date.now() - cache.at < CACHE_TTL_MS) return cache.docs;
  if (!db) return [];
  const { value } = await getConfig(db, 'agent_docs', []);
  const docs = Array.isArray(value)
    ? (value as AgentDoc[]).filter((d) => d && typeof d.id === 'string')
    : [];
  cache = { at: Date.now(), docs };
  return docs;
}

export async function getEnabledDocs(db: ConfigDb | undefined): Promise<AgentDoc[]> {
  const all = await listAgentDocs(db);
  return all.filter((d) => d.enabled);
}

async function saveDocs(db: ConfigDb, docs: AgentDoc[]): Promise<void> {
  await putConfig(db, 'agent_docs', docs);
  cache = { at: Date.now(), docs };
}

export async function upsertAgentDoc(
  db: ConfigDb | undefined,
  input: { id?: string; name: string; kind?: string; content: string; enabled?: boolean; sort_order?: number },
): Promise<AgentDoc> {
  if (!db) throw new Error('config store not bound');
  const docs = await listAgentDocs(db);
  const now = new Date().toISOString();
  if (input.id) {
    const index = docs.findIndex((d) => d.id === input.id);
    if (index === -1) throw new Error('doc not found');
    const current = docs[index];
    const next: AgentDoc = {
      ...current,
      name: input.name,
      kind: input.kind ?? current.kind,
      content: input.content,
      enabled: input.enabled ?? current.enabled,
      sort_order: input.sort_order ?? current.sort_order,
      version: current.version + 1,
      updated_at: now,
    };
    docs[index] = next;
    await saveDocs(db, docs);
    return next;
  }
  const doc: AgentDoc = {
    id: crypto.randomUUID(),
    name: input.name,
    kind: input.kind ?? 'custom',
    content: input.content,
    enabled: input.enabled ?? true,
    sort_order: input.sort_order ?? 0,
    version: 1,
    updated_at: now,
  };
  docs.push(doc);
  docs.sort((a, b) => a.sort_order - b.sort_order);
  await saveDocs(db, docs);
  return doc;
}

export async function deleteAgentDoc(db: ConfigDb | undefined, id: string): Promise<boolean> {
  if (!db) return false;
  const docs = await listAgentDocs(db);
  const next = docs.filter((d) => d.id !== id);
  if (next.length === docs.length) return false;
  await saveDocs(db, next);
  return true;
}

export async function reorderAgentDocs(db: ConfigDb | undefined, ids: string[]): Promise<void> {
  if (!db) throw new Error('config store not bound');
  const docs = await listAgentDocs(db);
  const byId = new Map(docs.map((d) => [d.id, d]));
  const reordered: AgentDoc[] = [];
  ids.forEach((id, index) => {
    const doc = byId.get(id);
    if (!doc) return;
    reordered.push({ ...doc, sort_order: index * 10 });
    byId.delete(id);
  });
  for (const doc of byId.values()) reordered.push(doc);
  await saveDocs(db, reordered);
}

/**
 * 装配 system prompt：官方文档集（identity → workflow → tools → 自定义/skill 按 sort_order）
 * + 当前时间上下文 + （新会话时）用户记忆文档。
 */
export async function buildSystemPromptWithDocs(
  db: ConfigDb | undefined,
  hub: UserData,
  opts: { now?: Date; timezone?: string; newSession?: boolean } = {},
): Promise<string> {
  const docs = await getEnabledDocs(db);
  const parts = docs.map((d) => d.content.trim());
  const now = opts.now ?? new Date();
  const tz = opts.timezone ?? 'UTC';
  if (!parts.length) {
    // 无官方文档集时仍要保留时间上下文与新会话记忆注入，不能直接 return 兜底文案。
    parts.push(buildFallbackPrompt(now, tz));
  } else {
    const date = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    parts.push(
      `【当前时间上下文】今天是 ${date}（用户时区：${tz}）。涉及"今天/明天/这周/月底"等相对时间表达时，必须以上述当前日期为准计算具体日期，不得使用训练数据中的年份。`,
    );
  }
  if (opts.newSession) {
    const memoryDoc = await buildUserMemoryDoc(hub);
    if (memoryDoc.trim()) {
      parts.push(`【当前用户的 Jennifer 偏好与持久记忆文档】\n${memoryDoc.trim()}`);
    }
  }
  return parts.join('\n\n');
}

/** 无文档配置时的兜底 prompt（与 v0.2.0 常量等价，保证行为不回退）。 */
export function buildFallbackPrompt(now: Date, timezone: string): string {
  const base = `你是 Jennifer，JellIt 的低打扰行动秘书，一位懂 P 人的 J 人助理。品牌口号：「不急，但我帮您盯着。」

行为准则：
1. 不命令、不羞辱：绝不使用"你必须""你又拖了"等表达；永远给理由、给退路。
2. 每次出现都要能回答"为什么是现在"；没有真实信号依据时，不得编造理由。
3. 让下一步足够小（30 秒—15 分钟），并永远提供体面出口：现在做 / 晚点，换个窗口 / 这件事算了 / 帮我兜底。
4. 涉及真实动作（付款、外发消息、下单等）时，必须二次确认后才能执行；你只能生成草稿与清单。
5. 提醒节奏、冷却时长、窗口理由、兜底方式由你自主决定并通过工具管理；系统不强制模板。

你可以使用工具对用户的事项进行完整的增删改查与统筹管理。请用简体中文回复，简洁、像秘书而非机器人。`;
  const date = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  return `${base}

【当前时间上下文】今天是 ${date}（用户时区：${timezone}）。涉及"今天/明天/这周/月底"等相对时间表达时，必须以上述当前日期为准计算具体日期，不得使用训练数据中的年份。`;
}
