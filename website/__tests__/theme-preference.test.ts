import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';

const script = readFileSync('public/design/appearance-v2.js', 'utf8');
const shell = `<script>${script}</script><select data-jellit-theme><option value="dark">Dark</option><option value="light">Light</option></select>`;

function open(stored: string | null, blocked = false) {
  return new JSDOM(shell, { url: 'https://example.test/auth/verify', runScripts: 'dangerously', beforeParse(win) {
    if (blocked) Object.defineProperty(win, 'localStorage', { get() { throw new Error('storage disabled'); } });
    else if (stored) win.localStorage.setItem('jellit.theme.v1', stored);
  } }).window;
}

describe('first paint and local appearance preference', () => {
  it.each([null, 'system', 'light', 'morning', 'dark'])('restores %s before mount', (stored) => {
    const win = open(stored);
    expect(win.document.documentElement.dataset.theme).toBe(stored === 'morning' || stored === 'light' ? 'light' : 'dark');
    if (stored === 'morning') expect(win.localStorage.getItem('jellit.theme.v1')).toBe('light');
    win.close();
  });
  it.each([false, true])('switches with storage blocked=%s', (blocked) => {
    const win = open(null, blocked);
    const select = win.document.querySelector('select')!;
    for (const mode of ['light', 'dark']) {
      select.value = mode;
      select.dispatchEvent(new win.Event('change', { bubbles: true }));
      expect(win.document.documentElement.dataset.theme).toBe(mode);
      if (!blocked) expect(win.localStorage.getItem('jellit.theme.v1')).toBe(mode);
    }
    win.close();
  });
});
