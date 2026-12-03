import Section from '../components/Section';
import { t, useLang } from '../i18n';

export default function Privacy() {
  const { lang } = useLang();
  return (
    <Section title={t('privacy.title', lang)} titleAs="h1">
      <div className="site-reading-copy space-y-4">
        <p>{t('privacy.body1', lang)}</p>
        <p>{t('privacy.body2', lang)}</p>
        <p>{t('privacy.body3', lang)}</p>
        <p translate="no">{t('privacy.body4', lang)}</p>
      </div>
    </Section>
  );
}
