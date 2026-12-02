import { useCallback, useEffect, useRef, useState } from 'react';
import { callback, login, loginMessage, logout, type Session } from './auth';
import { button, Workspace } from './Workspace';

export default function AppClient({ returning = false }: { returning?: boolean }) {
  const [session, setSession] = useState<Session | null>(null);
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(returning);
  const exchange = useRef<Promise<Session | null> | null>(null);
  const end = useCallback((message: string) => { setSession(null); setNotice(message); setBusy(false); }, []);

  useEffect(() => {
    const restore = (e: PageTransitionEvent) => { if (e.persisted) location.replace('/app'); };
    window.addEventListener('pageshow', restore);
    return () => window.removeEventListener('pageshow', restore);
  }, []);

  useEffect(() => {
    if (!returning) return;
    let live = true;
    // Keep StrictMode's repeated effect from consuming a single-use code twice.
    exchange.current ??= callback();
    exchange.current.then(s => { if (live) { setSession(s); setBusy(false); } }, e => { if (live) end(loginMessage(e)); });
    return () => { live = false; };
  }, [returning, end]);

  useEffect(() => {
    if (!session) return;
    exchange.current = null;
    const expire = () => end('登录已过期，请重新登录。');
    const check = () => { if (Date.now() >= session.expires) expire(); };
    const timer = window.setTimeout(expire, session.expires - Date.now());
    document.addEventListener('visibilitychange', check);
    return () => { clearTimeout(timer); document.removeEventListener('visibilitychange', check); };
  }, [session, end]);

  async function start(readOnly: boolean) {
    setBusy(true); setNotice('正在前往 CausallyID…');
    try { await login(readOnly); } catch (e) { end(loginMessage(e)); }
  }
  async function leave() {
    if (!session) return;
    setSession(null); setBusy(true); setNotice('本页已退出，正在结束 CausallyID 会话…');
    try { await logout(session); } catch { end('本页已退出；未确认 CausallyID 退出，请在账号服务中核对。'); }
  }

  return <main lang="zh-CN" className="qz-page mx-auto grid min-h-dvh max-w-2xl content-start gap-5 px-4 py-8 text-ink">
    <header className="flex flex-wrap items-center justify-between gap-2"><a href="/" className="inline-flex min-h-11 items-center font-semibold">JellIt · Jennifer</a>
      {document.documentElement.dataset.theme && <label>外观 <select className={button} aria-label="外观" data-jellit-theme defaultValue={document.documentElement.dataset.theme}><option value="dark">深色</option><option value="morning">晨光</option></select></label>}
      {session && <button className={button} onClick={leave}>退出登录</button>}</header>
    <h1 className="display text-3xl">我的行动事项</h1>
    {notice && <p role="status">{notice}</p>}
    {session ? <Workspace session={session} end={end} /> : busy ? (!notice && <p role="status">正在处理登录返回…</p>) : <div className="flex flex-wrap gap-3">
      <button className={button} onClick={() => void start(false)}>用 CausallyID 登录</button><button className={button} onClick={() => void start(true)}>只读登录</button>
    </div>}
  </main>;
}
