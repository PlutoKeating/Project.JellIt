import { NavLink } from 'react-router-dom';
import Wordmark from './Wordmark';
import LanguageToggle from './LanguageToggle';
import ThemeSelect from './ThemeSelect';
import { t, useLang } from '../i18n';

export default function Header() {
  const { lang } = useLang();
  return <header className="qz-nav"><div className="qz-nav-inner">
    <Wordmark />
    <nav className="qz-nav-links site-nav-links" aria-label={t('nav.primary', lang)}>
      <NavLink to="/features">{t('nav.features', lang)}</NavLink>
      <NavLink to="/download">{t('nav.download', lang)}</NavLink>
      <a href="/app" className="site-nav-app">Web App</a>
      <div className="site-preferences">
        <div className="site-appearance"><ThemeSelect lang={lang} />
          <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5"><circle cx="12" cy="12" r="8" /><path d="M12 4a8 8 0 0 1 0 16Z" fill="currentColor" /></svg>
        </div>
        <LanguageToggle />
      </div>
    </nav>
  </div></header>;
}
