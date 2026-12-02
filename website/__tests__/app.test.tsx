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
    expect(screen.getByLabelText('JellIt')).toBeInTheDocument();
  });

  it('uses the JellIt public name and English tagline in English', () => {
    localStorage.setItem('jnify-lang', 'en');
    renderApp('/');
    expect(screen.getByLabelText('JellIt')).toBeInTheDocument();
    expect(screen.getByText('Let things jell. A little more J.')).toBeInTheDocument();
  });

  it('renders home hero on /', () => {
    renderApp('/');
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(/不急，但我帮您盯着/);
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
