import { Link } from 'react-router-dom';
import { t, useLang } from '../i18n';

export default function Wordmark({ to = '/' }: { to?: string }) {
  const { lang } = useLang();
  return (
    <Link
      to={to}
      className="qz-brand min-h-11 text-ink"
      aria-label={`${t('brand.name', lang)} ${t('brand.jennifer', lang)}`}
    >
      <img src="/favicon.svg" alt="" width="24" height="24" />
      <span className="qz-wordmark">JellIt</span>
    </Link>
  );
}
