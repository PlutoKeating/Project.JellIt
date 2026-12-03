import { NavLink } from 'react-router-dom';
import Wordmark from './Wordmark';
import LanguageToggle from './LanguageToggle';
import ThemeToggle from './ThemeToggle';
import { t, useLang } from '../i18n';

export default function Header() {
  const { lang } = useLang();
  return <header className="qz-nav site-header"><div className="qz-nav-inner site-chrome-inner">
    <Wordmark />
    <nav className="qz-nav-links site-nav-links" aria-label={t('nav.primary', lang)}>
      <NavLink to="/features">{t('nav.features', lang)}</NavLink>
      <NavLink to="/download">{t('nav.download', lang)}</NavLink>
      <LanguageToggle />
      <ThemeToggle lang={lang} />
    </nav>
  </div></header>;
}
