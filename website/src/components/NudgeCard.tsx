import { t, useLang } from '../i18n';

export type NudgeAction = 'now' | 'later' | 'drop' | 'rescue';

export const NUDGE_ACTIONS: NudgeAction[] = ['now', 'later', 'drop', 'rescue'];

const CHIPS = ['nudge.chipReason', 'nudge.chipCost', 'nudge.chipLater'] as const;

export default function NudgeCard() {
  const { lang } = useLang();
  const tone: Record<NudgeAction, string> = {
    now: 'bg-accent-strong text-white',
    later: 'bg-card border border-line text-ink',
    drop: 'text-sub',
    rescue: 'bg-accent-soft text-ink border border-accent-soft',
  };
  return (
    <div
      className="rounded-[30px] border border-line bg-card p-6 shadow-focus"
      role="group"
      aria-label={t('nudge.eyebrow', lang)}
    >
      <div className="flex items-center justify-between gap-3">
        <p className="text-[11px] font-bold uppercase tracking-[0.18em] text-accent-strong">
          {t('nudge.eyebrow', lang)}
        </p>
        <span className="rounded-full border border-line px-2 py-0.5 text-[10px] font-semibold text-sub">
          {t('nudge.illustrative', lang)}
        </span>
      </div>
      <h3 className="mt-3 text-2xl font-extrabold text-ink">{t('nudge.title', lang)}</h3>
      <p className="mt-3 text-[15px] leading-relaxed text-sub">{t('nudge.reason', lang)}</p>
      <div className="mt-4 flex flex-wrap gap-2">
        {CHIPS.map((chip) => (
          <span key={chip} className="rounded-full bg-accent-soft px-3 py-1 text-xs font-medium text-ink">
            {t(chip, lang)}
          </span>
        ))}
      </div>
      <div className="mt-6 grid gap-2">
        {NUDGE_ACTIONS.map((a) => (
          <div
            key={a}
            className={`flex min-h-12 items-center justify-between rounded-2xl px-4 text-left text-sm font-semibold ${tone[a]}`}
          >
            <span>{t(`decisions.${a}`, lang)}</span>
            <span className="text-xs font-normal opacity-80">{t(`decisions.${a}D`, lang)}</span>
          </div>
        ))}
      </div>
      <p className="mt-5 text-center text-[11px] text-mute">{t('nudge.guard', lang)}</p>
    </div>
  );
}
