import { t, useLang } from '../i18n';

export default function LanguageToggle() {
  const { lang, toggle } = useLang();
  return (
    <button
      type="button"
      onClick={toggle}
      aria-label={t('nav.langLabel', lang)}
      aria-pressed={lang === 'en'}
      className="site-nav-control min-h-11"
    >
      {t('nav.lang', lang)}
    </button>
  );
}
