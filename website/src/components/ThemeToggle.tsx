import { useEffect, useState } from 'react';
import type { Lang } from '../i18n';

const isMorning = () => document.documentElement.dataset.theme === 'morning';

export default function ThemeToggle({ lang }: { lang: Lang }) {
  const [morning, setMorning] = useState(isMorning);
  useEffect(() => {
    // The pre-paint script applies preferences received from other tabs.
    const sync = () => setMorning(isMorning());
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, []);
  function toggle() {
    const next = morning ? 'dark' : 'morning';
    document.documentElement.dataset.theme = next;
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', morning ? '#000000' : '#fffcf7');
    try { localStorage.setItem('jellit.theme.v1', next); } catch { /* Keep the in-page choice if storage is blocked. */ }
    setMorning(!morning);
  }
  const label = morning ? (lang === 'zh' ? '切换到深色' : 'Switch to dark') : (lang === 'zh' ? '切换到晨光' : 'Switch to morning');
  return <button type="button" className="site-nav-control" aria-label={label} onClick={toggle}>
    <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
      {morning ? <path d="M20.5 14A8.7 8.7 0 0 1 10 3.5 8.7 8.7 0 1 0 20.5 14Z" /> : <><circle cx="12" cy="12" r="4" /><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5" /></>}
    </svg>
  </button>;
}
