import { Link } from 'react-router-dom';
import Section from '../components/Section';
import NudgeCard from '../components/NudgeCard';
import ScenarioCard from '../components/ScenarioCard';
import { t, useLang } from '../i18n';

export default function Home() {
  const { lang } = useLang();
  const highlight = t('hero.titleHighlight', lang);
  return <>
    <section className="qz-hero">
      <div className="qz-container qz-hero-inner">
        <h1 className="qz-display"><span className="whitespace-nowrap">{highlight}</span>{t('hero.title', lang).slice(highlight.length)}</h1>
        <p className="qz-lead">{t('hero.sub', lang)}</p>
        <div className="qz-action-stack">
          <div className="qz-action-row">
            <a className="qz-btn-white" href="/app">{t('hero.ctaPrimary', lang)}</a>
            <Link className="qz-link-arrow" to="/features">{t('hero.ctaSecondary', lang)} <span aria-hidden="true">→</span></Link>
          </div>
          <p className="qz-meta-line">{t('hero.trust', lang)}</p>
        </div>
        <div className="qz-hero-stage"><NudgeCard /></div>
      </div>
    </section>
    <Section title={t('scenarios.title', lang)}>
      <div className="qz-rail is-3">
        {(['bill', 'xm', 'quilt'] as const).map(k => <ScenarioCard key={k} title={t(`scenario.${k}.title`, lang)} body={t(`scenario.${k}.body`, lang)} />)}
      </div>
    </Section>
    <Section title={t('why.title', lang)}>
      <p className="site-reading-copy" translate="no">{t('why.body', lang)}</p>
      <Link to="/download" className="qz-link-arrow mt-6">{t('cta.button', lang)} <span aria-hidden="true">→</span></Link>
    </Section>
  </>;
}
