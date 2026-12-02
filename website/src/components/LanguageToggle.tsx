import { t, useLang } from '../i18n';

export default function LanguageToggle() {
  const { lang, toggle } = useLang();
  return (
    <button
      type="button"
      onClick={toggle}
      aria-label={t('nav.langLabel', lang)}
      aria-pressed={lang === 'en'}
      className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-full border border-line px-3 text-xs font-semibold text-sub transition-[background-color,border-color,color,filter] hover:border-accent hover:text-accent-strong"
    >
      {t('nav.lang', lang)}
    </button>
  );
}
