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
      <div className="site-preferences"><ThemeSelect lang={lang} /><LanguageToggle /></div>
    </nav>
  </div></header>;
}
