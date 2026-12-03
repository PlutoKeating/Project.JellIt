import Section from '../components/Section';
import { t, useLang } from '../i18n';

export default function About() {
  const { lang } = useLang();
  return <Section title={lang === 'zh' ? '关于 JellIt' : 'About Us'} titleAs="h1">
    <div className="site-reading-copy space-y-4"><p>{t('footer.slogan', lang)}</p>
      <p>{t('hero.sub', lang)}</p><p>{t('why.body', lang)}</p>
      <a className="qz-link-arrow" href="https://github.com/PlutoKeating/Project.JellIt">{lang === 'zh' ? '项目源码' : 'Project source'} →</a>
    </div>
  </Section>;
}
