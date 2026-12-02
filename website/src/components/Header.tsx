import { NavLink } from 'react-router-dom';
import Wordmark from './Wordmark';
import LanguageToggle from './LanguageToggle';
import { t, useLang } from '../i18n';

const items = [
  { to: '/', key: 'nav.home' },
  { to: '/features', key: 'nav.features' },
  { to: '/download', key: 'nav.download' },
] as const;

export default function Header() {
  const { lang } = useLang();
  return (
    <header className="sticky top-0 z-40 border-b border-line bg-paper/90 backdrop-blur">
      <nav aria-label={t('nav.primary', lang)} className="mx-auto flex max-w-3xl items-center justify-between px-5 py-3">
        <Wordmark />
        <div className="hidden items-center gap-1 sm:flex">
          {items.map((it) => (
            <NavLink
              key={it.to}
              to={it.to}
              end={it.to === '/'}
              className={({ isActive }) =>
                `rounded-md px-3 py-1.5 text-sm font-medium transition-[background-color,border-color,color,filter] ${
                  isActive ? 'bg-accent-soft text-accent-strong' : 'text-sub hover:text-ink'
                }`
              }
            >
              {t(it.key, lang)}
            </NavLink>
          ))}
          <span className="mx-2 h-4 w-px bg-line" aria-hidden="true" />
        </div>
        <div className="flex items-center gap-2">
          <select data-jellit-theme aria-label={lang === 'zh' ? '外观' : 'Appearance'}
            className="min-h-11 rounded-md border border-line bg-card px-1 text-xs text-sub"
            defaultValue={document.documentElement.dataset.theme ?? 'dark'}>
            <option value="dark">{lang === 'zh' ? '深色' : 'Dark'}</option>
            <option value="morning">{lang === 'zh' ? '晨光' : 'Morning'}</option>
          </select>
          <LanguageToggle />
        </div>
      </nav>
    </header>
  );
}
