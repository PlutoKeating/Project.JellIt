import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const css = readFileSync(resolve(process.cwd(), 'src/index.css'), 'utf8');

function token(name: string) {
  const match = css.match(new RegExp(`--color-${name}:\\s*(#[0-9A-Fa-f]{6})`));
  if (!match) throw new Error(`missing --color-${name}`);
  return match[1];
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
  it('keeps normal text and focus rings above WCAG AA', () => {
    expect(contrast('#FFFFFF', token('accent-strong'))).toBeGreaterThanOrEqual(4.5);
    expect(contrast(token('accent-strong'), token('accent-soft'))).toBeGreaterThanOrEqual(4.5);
    expect(contrast(token('mute'), token('paper'))).toBeGreaterThanOrEqual(4.5);
    expect(contrast(token('accent-strong'), token('paper'))).toBeGreaterThanOrEqual(3);
    expect(contrast(token('accent-strong'), token('card'))).toBeGreaterThanOrEqual(3);
  });

  it('uses a Latin font before CJK fallbacks for smart quotes', () => {
    const stack = css.match(/--font-sans:\s*([^;]+);/)?.[1] ?? '';
    const latin = stack.indexOf('"Noto Sans"');
    const cjk = stack.indexOf('"Microsoft YaHei"');
    expect(latin).toBeGreaterThan(-1);
    expect(cjk).toBeGreaterThan(-1);
    expect(latin).toBeLessThan(cjk);
  });
});
