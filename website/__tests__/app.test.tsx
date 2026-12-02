import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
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
    renderApp('/');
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

  it('exposes exactly one h1 on every route', async () => {
    for (const path of ['/', '/features', '/download']) {
      const { unmount } = renderApp(path);
      expect(await screen.findAllByRole('heading', { level: 1 })).toHaveLength(1);
      if (path === '/download') await screen.findByText(/无法获取版本信息/);
      unmount();
    }
  });

  it('labels the primary navigation and the website link accessibly', () => {
    renderApp('/');
    expect(screen.getByRole('navigation', { name: '主导航' })).toBeInTheDocument();
    const site = screen.getByRole('link', { name: '官网' });
    expect(site).toHaveAttribute('href', 'https://jnify.plutokeating.beer');
    expect(screen.queryByRole('link', { name: 'https://jnify.plutokeating.beer' })).not.toBeInTheDocument();
  });

  it('resolves the features route', () => {
    renderApp('/features');
    expect(screen.getByText(/Jennifer 会做什么/)).toBeInTheDocument();
  });

  it('resolves the download route', () => {
    renderApp('/download');
    expect(screen.getByText(/下载 JellIt/)).toBeInTheDocument();
  });

  it('explains the JellIt name story', () => {
    renderApp('/');
    expect(screen.getByRole('heading', { name: '为什么叫 JellIt？' })).toBeInTheDocument();
    expect(screen.getByText(/jell/)).toBeInTheDocument();
  });
});
