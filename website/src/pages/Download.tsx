import { useState } from 'react';
import ReactMarkdown from 'react-markdown';
import { fileKey, releaseBase, type Channel, type Channels, type ReleaseFile } from '../../../backend/src/releases/contract';
import { useReleases } from '../hooks/useReleases';
import Section from '../components/Section';
import { t, useLang } from '../i18n';

function select(channels: Channels, requested: Channel, purpose: ReleaseFile['purpose']) {
  const candidates: Channel[] = requested === 'stable' ? ['stable', 'preview'] : ['preview'];
  for (const channel of candidates) {
    const release = channels[channel];
    const file = release?.files.find(f => f.purpose === purpose);
    if (release && file) return { requested, channel, release, file, fallback: channel !== requested };
  }
}

export default function Download() {
  const { lang } = useLang();
  const zh = lang === 'zh';
  const { status, release: channels, refetch } = useReleases();
  const [requested, choose] = useState<Channel>('stable');
  const label = (c: Channel) => c === 'stable' ? (zh ? '稳定版' : 'Stable') : (zh ? '预览版' : 'Preview');
  const title = t('download.hero.title', lang);
  if (!channels) return <Section title={title} titleAs="h1">
    {status === 'loading' ? <p role="status">{zh ? '正在读取发行渠道…' : 'Loading release channels…'}</p> :
      <div role="alert"><p>{t('download.error', lang)}</p>
        <button type="button" onClick={refetch} className="mt-4 min-h-11 rounded-md border border-line px-5">{t('download.retry', lang)}</button></div>}
  </Section>;

  const apk = select(channels, requested, 'install');
  const store = select(channels, requested, 'store');
  const notes = apk?.release ?? channels[requested];
  function asset(result: NonNullable<typeof apk>) {
    const { channel, release, file, fallback } = result;
    const install = file.purpose === 'install';
    const kind = install ? (zh ? '可安装的 APK' : 'installable APK') : (zh ? '商店 AAB' : 'store AAB');
    return <div>
      {fallback && <p role="status" className="mb-3 text-sm text-sub">{zh ? `稳定版暂无${kind}，本次提供预览版 ${release.version}。` : `Stable has no ${kind}; offering Preview ${release.version}.`}</p>}
      <a href={`${releaseBase}/${fileKey(release, file)}`} download className="flex min-h-12 flex-wrap items-center gap-x-4 gap-y-1 rounded-card border border-line bg-card p-5 hover:border-accent">
        <strong className="min-w-0 max-w-full overflow-x-auto whitespace-nowrap">{file.name}</strong>
        <span className="text-sm text-sub">{label(channel)} {release.version} · {(file.size / 1048576).toFixed(1)} MB</span>
        <span className={install ? 'ml-auto rounded-md bg-accent-strong px-4 py-2 text-sm font-bold text-inverse' : 'ml-auto text-sm text-sub'}>
          {install ? (zh ? '安装 APK' : 'Download APK') : t('download.play', lang)} ↓
        </span>
      </a>
    </div>;
  }
  return <>
    <Section title={title} titleAs="h1">
      <p className="text-sub">{zh ? '推荐稳定版。要试用最新发行，请选择预览版。' : 'Stable is recommended. Choose Preview to try the newest release.'}</p>
      <div role="group" aria-label={zh ? '发行渠道' : 'Release channel'} className="mt-4 flex flex-wrap gap-2">
        {(['stable', 'preview'] as const).map(c => <button type="button" key={c} aria-pressed={requested === c} onClick={() => choose(c)}
          className="min-h-11 rounded-md border border-line px-5 aria-pressed:border-accent aria-pressed:bg-accent-soft">{label(c)}</button>)}
        <button type="button" onClick={refetch} className="min-h-11 px-2 text-sm text-sub underline">{zh ? '刷新渠道' : 'Refresh channels'}</button>
      </div>
    </Section>
    <Section title={t('download.android', lang)}>
      {apk ? asset(apk) : <p role="status">{zh ? '暂无可安装的 APK。' : 'No installable APK is available.'}</p>}
      <p className="mt-4 text-xs text-mute">{t('download.ios', lang)}</p>
    </Section>
    {store && <Section title={zh ? '商店分发' : 'Store distribution'}>{asset(store)}</Section>}
    {notes && <Section title={`${t('download.releaseNotes', lang)} · ${notes.version}`}>
      <div className="space-y-2 break-words text-sm text-sub [&_pre]:overflow-auto" translate="no"><ReactMarkdown allowedElements={['p', 'ul', 'ol', 'li', 'strong', 'em', 'code', 'pre', 'h2', 'h3']} unwrapDisallowed>{notes.notes}</ReactMarkdown></div>
    </Section>}
  </>;
}
