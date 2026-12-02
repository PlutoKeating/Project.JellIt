import { describe, it, expect, vi, afterEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { LangProvider } from '../src/i18n';
import Download from '../src/pages/Download';
import fixture from '../../backend/test/fixtures/release-channels.json';

function renderDownload(index: unknown = fixture) {
  const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    if (input !== '/api/releases/channels') throw new Error(`Unexpected network: ${input}`);
    return Response.json(index);
  });
  render(<LangProvider><Download /></LangProvider>);
  return spy;
}
const apk = () => screen.findByRole('link', { name: /app-release\.apk/ });

describe('Download page', () => {
  afterEach(() => vi.restoreAllMocks());
  it('defaults to a version-pinned stable APK; offers preview only by choice', async () => {
    const spy = renderDownload();
    expect(await apk()).toHaveAttribute('href', '/api/releases/files/v0.2.0/app-release.apk');
    expect(screen.getByRole('heading', { name: '下载 JellIt' })).toBeInTheDocument();
    expect(screen.getByText('app-release.apk')).toHaveClass('whitespace-nowrap');
    expect(screen.getByText('修复网络权限').tagName).toBe('LI');
    fireEvent.click(screen.getByRole('button', { name: '预览版' }));
    expect(await apk()).toHaveAttribute('href', '/api/releases/files/v0.3.0/app-release.apk');
    expect(spy.mock.calls.map(([url]) => url)).toEqual(['/api/releases/channels']);
  });
  for (const stable of [null, { ...fixture.stable, files: fixture.stable.files.slice(1) }]) {
    it(`explains preview substitution when ${stable ? 'stable has only AAB' : 'there is only one release'}`, async () => {
      renderDownload({ ...fixture, stable });
      expect(await screen.findByText(/稳定版暂无可安装的 APK，本次提供预览版 v0\.3\.0/)).toBeInTheDocument();
      expect(await apk()).toHaveAttribute('href', '/api/releases/files/v0.3.0/app-release.apk');
      if (stable) expect(screen.getByRole('link', { name: /app-release.aab/ })).toHaveAttribute('href', '/api/releases/files/v0.2.0/app-release.aab');
    });
  }
  it('never offers the store bundle as a direct install when both APKs are unavailable', async () => {
    renderDownload({ ...fixture, preview: null, stable: { ...fixture.stable, files: fixture.stable.files.slice(1) } });
    expect(await screen.findByText(/暂无可安装的 APK/)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /安装 APK/ })).toBeNull();
    expect(screen.getByRole('link', { name: /Google Play.*AAB/ })).toHaveAttribute('href', '/api/releases/files/v0.2.0/app-release.aab');
  });
  it('recovers on retry without contacting a mirror', async () => {
    const spy = renderDownload(null);
    expect(await screen.findByRole('alert')).toHaveTextContent(/无法获取版本信息/);
    spy.mockResolvedValue(Response.json(fixture));
    fireEvent.click(screen.getByText('重试'));
    expect(await apk()).toHaveAttribute('href', '/api/releases/files/v0.2.0/app-release.apk');
    expect(spy.mock.calls.map(([url]) => url)).toEqual(Array(2).fill('/api/releases/channels'));
  });
  it('discards stale links when refreshing and does not substitute on service failure', async () => {
    const spy = renderDownload();
    await apk();
    spy.mockResolvedValueOnce(new Response(null, { status: 503 }));
    fireEvent.click(screen.getByRole('button', { name: '刷新渠道' }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.queryByRole('link')).toBeNull();
    expect(spy.mock.calls.map(([url]) => url)).toEqual(Array(2).fill('/api/releases/channels'));
  });
  it('does not silently switch an explicit preview request back to stable', async () => {
    renderDownload({ ...fixture, preview: null });
    await apk();
    fireEvent.click(screen.getByRole('button', { name: '预览版' }));
    expect(await screen.findByText(/暂无可安装的 APK/)).toBeInTheDocument();
    expect(screen.queryByRole('link')).toBeNull();
  });
});
