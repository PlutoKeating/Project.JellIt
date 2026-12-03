import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { LangProvider } from '../src/i18n';
import App from '../src/App';

function renderApp(path = '/') {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <LangProvider>
        <App />
      </LangProvider>
    </MemoryRouter>,
  );
}

describe('App routing', () => {
  beforeEach(() => {
    localStorage.clear();
    // 下载页会触发 GitHub fetch；jsdom/Node 下避免真实网络请求
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'));
  });

  it('renders header wordmark on all routes', () => {
    renderApp('/');
    expect(screen.getByRole('link', { name: 'JellIt Jennifer' })).toBeInTheDocument();
  });

  it('uses the JellIt public name and English tagline in English', () => {
    localStorage.setItem('jnify-lang', 'en');
    renderApp('/about');
    expect(screen.getByRole('link', { name: 'JellIt Jennifer' })).toBeInTheDocument();
    expect(screen.getByText('Let things jell. A little more J.')).toBeInTheDocument();
  });

  it('renders home hero on /', () => {
    renderApp('/');
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(/不急，但我帮您盯着/);
  });

  it('keeps the Chinese hero word 不急 together', () => {
    renderApp('/');
    const h1 = screen.getByRole('heading', { level: 1 });
    expect(h1.querySelector('.whitespace-nowrap')).toHaveTextContent('不急');
  });

  it('renders visible nudge chips instead of raw i18n keys', () => {
    renderApp('/');
    expect(document.body.textContent).not.toMatch(/chipReason|chipCost|chipLater/);
    expect(screen.getByText('为什么是现在')).toBeInTheDocument();
    expect(screen.getByText('约 30 秒')).toBeInTheDocument();
    expect(screen.getByText('可晚点')).toBeInTheDocument();
  });

  it('does not render literal Markdown emphasis markers in English', () => {
    localStorage.setItem('jnify-lang', 'en');
    renderApp('/');
    expect(document.body.textContent).not.toMatch(/\*/);
    expect(screen.getByText(/why now/)).toBeInTheDocument();
    expect(screen.getByText(/choice and a comfortable moment/)).toBeInTheDocument();
  });

  it('uses a sane heading order on home', () => {
    renderApp('/');
    const levels = screen.getAllByRole('heading').map((heading) => Number(heading.tagName.slice(1)));
    expect(levels[0]).toBe(1);
    expect(levels[1]).toBe(2);
  });

  it('gives the primary CTA an immediate, non-transitioning focus ring', () => {
    renderApp('/');
    const cta = screen.getByRole('link', { name: '把一件小事交给 Jennifer' });
    expect(cta.className).not.toContain('transition-colors');
  });

  it('gives mobile footer links and the language toggle 44px touch targets', () => {
    renderApp('/');
    const footer = screen.getByRole('contentinfo');
    expect(within(footer).getAllByRole('link').map(a => a.textContent)).toEqual(['About Us', 'Terms & Conditions', 'Privacy Policy']);
    for (const name of ['About Us', 'Terms & Conditions', 'Privacy Policy']) {
      expect(within(footer).getByRole('link', { name })).toHaveClass('min-h-11');
    }
    expect(screen.getByRole('button', { name: /当前语言/ })).toHaveClass('min-h-11');
  });

  it('exposes exactly one h1 on every route', async () => {
    for (const path of ['/', '/features', '/download', '/about', '/terms', '/privacy']) {
      const { unmount } = renderApp(path);
      expect(await screen.findAllByRole('heading', { level: 1 })).toHaveLength(1);
      if (path === '/download') await screen.findByText(/无法获取版本信息/);
      unmount();
    }
  });

  it('labels the public navigation and home link accessibly', () => {
    renderApp('/');
    const nav = within(screen.getByRole('navigation', { name: '主导航' }));
    expect(nav.getAllByRole('link').map(a => [a.textContent, a.getAttribute('href')])).toEqual([['亮点','/features'], ['下载','/download']]);
    expect(nav.getAllByRole('button')).toHaveLength(2);
    expect(nav.getByRole('button', { name: '切换到晨光' })).toHaveTextContent('');
    expect(within(screen.getByRole('banner')).getByRole('link', { name: 'JellIt Jennifer' })).toHaveAttribute('href', '/');
  });

  it.each([['/about','关于 JellIt'], ['/terms','条款与条件'], ['/privacy','隐私政策']])('opens %s as distinct content', (path, name) => {
    renderApp(path);
    expect(screen.getByRole('heading', { level: 1, name })).toBeInTheDocument();
  });

  it('resolves the features route', () => {
    renderApp('/features');
    expect(screen.getByText(/Jennifer 会做什么/)).toBeInTheDocument();
  });

  it('keeps the retired verification link informational', () => {
    vi.mocked(globalThis.fetch).mockClear();
    renderApp('/auth/verify');
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('这个链接已不再使用');
    expect(within(screen.getByRole('main')).getByRole('link')).toHaveAttribute('href', '/download');
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('resolves the download route', async () => {
    renderApp('/download');
    expect(screen.getByText(/下载 JellIt/)).toBeInTheDocument();
    await screen.findByText(/无法获取版本信息/);
  });

  it('explains the JellIt name story', () => {
    renderApp('/');
    expect(screen.getByRole('heading', { name: '为什么叫 JellIt？' })).toBeInTheDocument();
    expect(screen.getByText(/jell/)).toBeInTheDocument();
  });
});
