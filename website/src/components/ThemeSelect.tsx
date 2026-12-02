import type { Lang } from '../i18n';

export default function ThemeSelect({ lang }: { lang: Lang }) {
  return <select data-jellit-theme aria-label={lang === 'zh' ? '外观' : 'Appearance'}
    className="min-h-11 rounded-md border border-line bg-card px-1 text-xs text-sub"
    defaultValue={document.documentElement.dataset.theme ?? 'dark'}>
    <option value="dark">{lang === 'zh' ? '深色' : 'Dark'}</option>
    <option value="morning">{lang === 'zh' ? '晨光' : 'Morning'}</option>
  </select>;
}
