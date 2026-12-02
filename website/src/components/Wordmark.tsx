import { Link } from 'react-router-dom';
import { t, useLang } from '../i18n';

export default function Wordmark({ to = '/' }: { to?: string }) {
  const { lang } = useLang();
  return (
    <Link
      to={to}
      className="qz-brand inline-flex items-center gap-2"
      aria-label={`${t('brand.name', lang)} ${t('brand.jennifer', lang)}`}
    >
      <span className="text-base font-semibold tracking-tight text-ink">
        <span className="qz-wordmark">JellIt</span>
        <span className="ml-1.5 text-[11px] font-semibold text-sub">{t('brand.jennifer', lang)}</span>
      </span>
    </Link>
  );
}
