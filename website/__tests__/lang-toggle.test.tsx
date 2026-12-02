import { describe, it, expect, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { BrowserRouter } from 'react-router-dom';
import { LangProvider, useLang } from '../src/i18n';
import LanguageToggle from '../src/components/LanguageToggle';

function Probe() {
  const { lang } = useLang();
  return <span data-testid="lang">{lang}</span>;
}

describe('LanguageToggle', () => {
  beforeEach(() => localStorage.clear());

  it('defaults to zh and toggles to en, persisting', () => {
    render(
      <BrowserRouter>
        <LangProvider>
          <Probe />
          <LanguageToggle />
        </LangProvider>
      </BrowserRouter>,
    );
    expect(screen.getByTestId('lang').textContent).toBe('zh');
    fireEvent.click(screen.getByRole('button'));
    expect(screen.getByTestId('lang').textContent).toBe('en');
    expect(localStorage.getItem('jnify-lang')).toBe('en');
  });

  it('exposes toggle state, a descriptive name and updates page metadata', () => {
    render(
      <BrowserRouter>
        <LangProvider>
          <LanguageToggle />
        </LangProvider>
      </BrowserRouter>,
    );
    const button = screen.getByRole('button', { name: /当前语言：中文/ });
    expect(button).toHaveAttribute('aria-pressed', 'false');
    expect(document.title).toBe('JellIt · Jennifer — 让事情慢慢成形，多一点 J。');
    expect(document.querySelector('meta[name="description"]')?.getAttribute('content')).toContain(
      '低打扰行动秘书',
    );

    fireEvent.click(button);
    expect(button).toHaveAttribute('aria-pressed', 'true');
    expect(document.title).toBe('JellIt · Jennifer — Let things jell. A little more J.');
    expect(document.querySelector('meta[name="description"]')?.getAttribute('content')).toContain(
      'low-interruption action secretary',
    );
  });

  it('reads persisted en', () => {
    localStorage.setItem('jnify-lang', 'en');
    render(
      <BrowserRouter>
        <LangProvider>
          <Probe />
        </LangProvider>
      </BrowserRouter>,
    );
    expect(screen.getByTestId('lang').textContent).toBe('en');
  });
});
