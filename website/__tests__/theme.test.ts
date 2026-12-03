import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const css = readFileSync(resolve(process.cwd(), 'src/index.css'), 'utf8');
const tokens = (file: string) => readFileSync(resolve(process.cwd(), `design/bee7e7b/tokens/${file}.css`), 'utf8');

function familyValue(sheet: string, role: string): string {
  const value = sheet.match(new RegExp(`--qz-${role}:\\s*([^;]+);`))?.[1];
  if (!value) throw new Error(`missing --qz-${role}`);
  return value.startsWith('var(') ? familyValue(sheet, value.slice(9, -1)) : value;
}

function luminance(hex: string) {
  const channels = hex
    .replace('#', '')
    .match(/../g)!
    .map((part) => parseInt(part, 16) / 255)
    .map((value) => (value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4));
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function contrast(a: string, b: string) {
  const light = Math.max(luminance(a), luminance(b));
  const dark = Math.min(luminance(a), luminance(b));
  return (light + 0.05) / (dark + 0.05);
}

describe('theme contrast', () => {
  it.each(['colors', 'light'])('keeps normal text and focus rings above WCAG AA in %s', (file) => {
    const sheet = file === 'light' ? readFileSync('src/light.css', 'utf8') : tokens(file);
    const token = (name: string) => {
      const role = css.match(new RegExp(`--color-${name}: var\\(--qz-([\\w-]+)\\)`))?.[1];
      if (!role) throw new Error(`missing --color-${name}`);
      return familyValue(sheet, role);
    };
    expect(contrast(token('inverse'), token('accent-strong'))).toBeGreaterThanOrEqual(4.5);
    expect(contrast(token('accent-strong'), token('accent-soft'))).toBeGreaterThanOrEqual(4.5);
    expect(contrast(token('mute'), token('paper'))).toBeGreaterThanOrEqual(4.5);
    for (const bg of ['paper', 'card']) {
      expect(contrast(token('sub'), token(bg))).toBeGreaterThanOrEqual(4.5);
      expect(contrast(familyValue(sheet, 'focus'), token(bg))).toBeGreaterThanOrEqual(3);
    }
  });

  it('uses a Latin font before CJK fallbacks for smart quotes', () => {
    expect(css).toContain('--font-sans: var(--qz-font-sans)');
    const stack = familyValue(tokens('typography'), 'font-sans');
    const latin = stack.indexOf('"Sora"');
    const cjk = stack.indexOf('"Microsoft YaHei"');
    expect(latin).toBeGreaterThan(-1);
    expect(cjk).toBeGreaterThan(-1);
    expect(latin).toBeLessThan(cjk);
  });
});
