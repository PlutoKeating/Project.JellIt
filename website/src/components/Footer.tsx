import { Link } from 'react-router-dom';
import { t, useLang } from '../i18n';

const PROD_DOMAIN = 'https://jellit.plutokeating.beer';

export default function Footer() {
  const { lang } = useLang();
  const year = new Date().getFullYear();
  return (
    <footer className="border-t border-line bg-paper">
      <div className="mx-auto max-w-3xl px-5 pt-10 pb-28 sm:pb-10">
        <p className="text-sm font-semibold text-ink">{t('footer.slogan', lang)}</p>
        <p className="mt-1 text-xs text-sub">{t('footer.rights', lang)}</p>
        <div className="mt-6 flex flex-wrap gap-x-5 gap-y-2 text-xs text-sub">
          <Link to="/" className="inline-flex min-h-11 items-center hover:text-accent-strong sm:min-h-0">
            {t('nav.home', lang)}
          </Link>
          <Link to="/features" className="inline-flex min-h-11 items-center hover:text-accent-strong sm:min-h-0">
            {t('nav.features', lang)}
          </Link>
          <Link to="/download" className="inline-flex min-h-11 items-center hover:text-accent-strong sm:min-h-0">
            {t('nav.download', lang)}
          </Link>
          <Link to="/privacy" className="inline-flex min-h-11 items-center hover:text-accent-strong sm:min-h-0">
            {t('footer.privacy', lang)}
          </Link>
          <a href={PROD_DOMAIN} className="inline-flex min-h-11 items-center hover:text-accent-strong sm:min-h-0">
            {t('footer.domain', lang)}
          </a>
        </div>
        <p className="mt-3 text-[11px] text-mute" translate="no">
          {t('footer.attribution', lang)}
        </p>
        <p className="mt-6 flex flex-wrap items-center gap-2 text-[11px] text-mute">
          <span>{t('footer.opensource', lang)}</span>
          <span aria-hidden="true">·</span>
          <span>&copy; {year} JellIt</span>
        </p>
      </div>
    </footer>
  );
}
