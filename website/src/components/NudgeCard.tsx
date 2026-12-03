import { t, useLang } from '../i18n';

export type NudgeAction = 'now' | 'later' | 'drop' | 'rescue';
export const NUDGE_ACTIONS: NudgeAction[] = ['now', 'later', 'drop', 'rescue'];

export default function NudgeCard() {
  const { lang } = useLang();
  return <div className="qz-stage-wrap">
    <div className="qz-stage-rim" aria-hidden="true" />
    <div className="qz-stage site-demo" role="group" aria-label={t('nudge.eyebrow', lang)}>
      <div className="qz-stage-pane">
        <div className="qz-stage-label"><span className="qz-led" aria-hidden="true" /> Jennifer · <span>{t('nudge.illustrative', lang)}</span></div>
        <h2 className="qz-title">{t('nudge.title', lang)}</h2>
        <div><p className="site-demo-label">{t('nudge.chipReason', lang)}</p><p className="site-reading-copy">{t('nudge.reason', lang)}</p></div>
        <blockquote className="site-draft">{t('nudge.draft', lang)}</blockquote>
        <p className="qz-stage-label"><span>{t('nudge.chipCost', lang)}</span> · <span>{t('nudge.chipLater', lang)}</span></p>
      </div>
      <div className="qz-stage-divider" aria-hidden="true" />
      <div className="qz-stage-pane">
        <p className="qz-stage-label">{lang === 'zh' ? '你的选择' : 'Your decision'}</p>
        <dl>{NUDGE_ACTIONS.map(a => <div className="site-decision" key={a}><dt>{t(`decisions.${a}`, lang)}</dt><dd>{t(`decisions.${a}D`, lang)}</dd></div>)}</dl>
      </div>
    </div>
  </div>;
}
