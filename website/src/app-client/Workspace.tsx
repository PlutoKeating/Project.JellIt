import { useEffect, useRef, useState } from 'react';
import { readScope, type Session, writeScope } from './auth';
import { ApiError, capture, decide, decisions, list, type Decision, type Item } from './items';

export const button = 'min-h-11 rounded-card border border-line bg-card px-4 text-ink hover:bg-accent-soft disabled:opacity-60';
const statuses: Record<string, string> = { parked: '待处理', done: '已完成', abandoned: '已放弃', rescued: '已交给 Jennifer 兜底', window_candidate: '有机会窗口', nudged: '已提醒' };

export function Workspace({ session, end }: { session: Session; end: (notice: string) => void }) {
  const [items, setItems] = useState<Item[] | null>(null);
  const [selected, select] = useState('');
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [receipt, setReceipt] = useState('');
  const [revision, refresh] = useState(0);
  const request = useRef<AbortController | null>(null);
  const canRead = session.scopes.includes(readScope);
  const canWrite = session.scopes.includes(writeScope);
  const detail = items?.find(i => i.id === selected);

  useEffect(() => {
    if (!canRead) return;
    const controller = new AbortController();
    request.current = controller;
    setItems(null); setBusy(true); setError('');
    list(session, controller.signal).then(rows => {
      if (!controller.signal.aborted) setItems(rows);
    }).catch(e => {
      if (!controller.signal.aborted && !authFailure(e, end)) setError('事项未能读取。请检查连接后刷新。');
    }).finally(() => { if (!controller.signal.aborted) setBusy(false); });
    return () => { controller.abort(); request.current?.abort(); };
  }, [revision, session, canRead, end]);

  async function submit(choice?: Decision) {
    if (!canWrite || busy || !items || (choice ? !detail : !draft.trim())) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true); setError(''); setReceipt('');
    try {
      if (choice && detail) {
        const message = await decide(session, detail.id, choice, controller.signal);
        if (controller.signal.aborted) return;
        setReceipt(message);
      } else {
        const result = await capture(session, draft.trim(), controller.signal);
        if (controller.signal.aborted) return;
        select(result.id); setDraft(''); setReceipt(result.message);
      }
      refresh(n => n + 1);
    } catch (e) {
      if (controller.signal.aborted || authFailure(e, end)) return;
      setItems(null); // Capture/decision POST has no client idempotency key; re-read before another write.
      setError('未收到有效回执。请先刷新核对事项，避免重复提交。');
      setBusy(false);
    }
  }

  if (!canRead) return <p role="status">本次授权不含事项读取权限，请退出并重新授权。</p>;
  return <>
    {!canWrite && <p role="status">只读：本次授权只能查看事项，不能创建或决定。</p>}
    {canWrite && <form className="grid gap-2" onSubmit={e => { e.preventDefault(); void submit(); }}>
      <label htmlFor="capture">托付一件小事</label>
      <textarea id="capture" className="rounded-card border border-line bg-card p-3" value={draft} disabled={busy} onChange={e => setDraft(e.target.value)} />
      <button className={button} disabled={busy || !items || !draft.trim()}>交给 Jennifer</button>
    </form>}
    {receipt && <p role="status">{receipt}</p>}
    {error && <p role="alert">{error}</p>}
    <section aria-label="事项列表" className="grid gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2"><h2 className="text-xl">全部事项</h2><button className={button} disabled={busy} onClick={() => refresh(n => n + 1)}>刷新事项</button></div>
      {busy && <p role="status">{items ? '正在提交…' : '正在读取事项…'}</p>}
      {items?.length === 0 && <p>还没有事项。</p>}
      <ul className="grid gap-2">{items?.map(i => <li key={i.id}>
        <button className={`${button} w-full break-words text-left`} aria-expanded={i.id === selected} disabled={busy} onClick={() => select(i.id === selected ? '' : i.id)}>{i.title} · {statuses[i.status] || i.status}</button>
        {detail?.id === i.id && <section aria-label="事项详情" className="grid gap-2 break-words rounded-card border border-line bg-card p-4">
          <h3 className="font-semibold">事项详情</h3><p className="whitespace-pre-wrap">{i.raw_text}</p>
          {i.due_at && <p>期限：<time dateTime={i.due_at}>{new Date(i.due_at).toLocaleString()}</time></p>}
          {i.reason_text && <p>提醒理由：{i.reason_text}</p>}
          {canWrite && ['parked','window_candidate','nudged','deferred'].includes(i.status) && <div className="flex flex-wrap gap-2" aria-label="选择决定">{(Object.keys(decisions) as Decision[]).map(d => <button className={button} key={d} disabled={busy} onClick={() => void submit(d)}>{decisions[d]}</button>)}</div>}
        </section>}
      </li>)}</ul>
    </section>
    <p className="text-sm text-sub">决定后显示服务器回执。网页未获独立行为反馈权限，不会发送评分或评论。</p>
  </>;
}

function authFailure(e: unknown, end: (notice: string) => void) {
  if (!(e instanceof ApiError) || ![401, 410].includes(e.status)) return false;
  end(e.status === 410 ? '账号已删除，本页会话已清除。' : '登录已失效或权限不足，请重新登录。');
  return true;
}
