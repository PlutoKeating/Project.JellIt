import { useEffect, useState } from 'react';
import type { Lang } from '../i18n';

const isLight = () => document.documentElement.dataset.theme === 'light';

export default function ThemeToggle({ lang }: { lang: Lang }) {
  const [light, setLight] = useState(isLight);
  useEffect(() => {
    // The pre-paint script applies preferences received from other tabs.
    const sync = () => setLight(isLight());
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, []);
  function toggle() {
    const next = light ? 'dark' : 'light';
    window.jellitTheme.set(next);
    setLight(!light);
  }
  const label = light ? (lang === 'zh' ? '切换到深色' : 'Switch to dark') : (lang === 'zh' ? '切换到浅色' : 'Switch to light');
  return <button type="button" className="site-nav-control" aria-label={label} onMouseDown={event => event.preventDefault()} onClick={toggle}>
    <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
      {light ? <path d="M20.5 14A8.7 8.7 0 0 1 10 3.5 8.7 8.7 0 1 0 20.5 14Z" /> : <><circle cx="12" cy="12" r="4" /><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5" /></>}
    </svg>
  </button>;
}
