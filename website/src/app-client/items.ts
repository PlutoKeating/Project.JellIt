import { type Session, readScope, writeScope } from './auth';

export type Item = { id: string; title: string; raw_text: string; status: string; category: string; due_at: string | null; reason_text?: string | null };
export const decisions = { now: '已完成', later: '晚点', rescue: '请 Jennifer 兜底', drop: '放弃这件事' } as const;
export type Decision = keyof typeof decisions;
export class ApiError extends Error {
  constructor(readonly status: number) { super(`HTTP ${status}`); }
}
function record(v: unknown): v is Record<string, unknown> { return typeof v === 'object' && v !== null; }
function item(v: unknown): v is Item {
  return record(v) && ['id','title','raw_text','category','status'].every(k => typeof v[k] === 'string') &&
    (v.due_at === null || typeof v.due_at === 'string') && (v.reason_text == null || typeof v.reason_text === 'string');
}
async function request(session: Session, path: string, signal: AbortSignal, data?: object): Promise<unknown> {
  if (Date.now() >= session.expires) throw new ApiError(401);
  if (!session.scopes.includes(data ? writeScope : readScope)) throw new ApiError(403);
  const response = await fetch('/v1/items' + path, { method: data ? 'POST' : 'GET',
    headers: { Accept: 'application/json', Authorization: `Bearer ${session.access}`, ...(data && { 'Content-Type': 'application/json' }) },
    body: data && JSON.stringify(data), signal, redirect: 'error', mode: 'same-origin', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
  });
  if (!response.ok) throw new ApiError(response.status);
  return response.json();
}
export async function list(s: Session, signal: AbortSignal) {
  const rows = await request(s, '', signal);
  if (!Array.isArray(rows) || !rows.every(item)) throw new Error('invalid list');
  return rows;
}
export async function capture(s: Session, text: string, signal: AbortSignal) {
  const result = await request(s, '/capture', signal, { raw_text: text });
  if (!record(result) || !item(result.item) || typeof result.message !== 'string') throw new Error('invalid capture receipt');
  return { id: result.item.id, message: result.message };
}
export async function decide(s: Session, id: string, decision: Decision, signal: AbortSignal) {
  const result = await request(s, `/${encodeURIComponent(id)}/decision`, signal, { decision });
  if (!record(result) || result.id !== id || typeof result.message !== 'string' || typeof result.status !== 'string') throw new Error('invalid decision receipt');
  return result.message;
}
