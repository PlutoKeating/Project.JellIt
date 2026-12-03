import { Link } from 'react-router-dom';
import { t, useLang } from '../i18n';
import { PUBLIC_SITE_URL } from '../config/site';

export default function Footer() {
  const { lang } = useLang();
  const year = new Date().getFullYear();
  return (
    <footer className="qz-footer">
      <div className="qz-container"><div className="qz-footer-inner">
        <p>{t('footer.slogan', lang)}</p>
        <div className="qz-footer-links">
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
          <a href={PUBLIC_SITE_URL} className="inline-flex min-h-11 items-center hover:text-accent-strong sm:min-h-0">
            {t('footer.domain', lang)}
          </a>
          <a className="inline-flex min-h-11 items-center" href="/app">Web App</a>
        </div>
        </div>
        <p className="mt-3 text-sm text-mute" translate="no">
          {t('footer.attribution', lang)}
        </p>
        <p className="mt-2 flex flex-wrap items-center gap-2 text-sm text-mute">
          <span>{t('footer.opensource', lang)}</span>
          <span aria-hidden="true">·</span>
          <span>&copy; {year} JellIt</span>
        </p>
      </div>
    </footer>
  );
}
