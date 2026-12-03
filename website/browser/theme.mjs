/* global document, window, CSS, localStorage, history, location, getComputedStyle, scrollX, scrollY */
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright';

const origin = process.env.SITE_URL || 'http://127.0.0.1:4173';
const output = process.env.SCREENSHOTS;
if (output) await mkdir(output, { recursive: true });

// Inspect the browser's parsed production sheets, including vendor @imports and nested layers.
function audit() {
  let found = false;
  function walk(rules) {
    for (const rule of rules) {
      if (rule.selectorText?.includes('data-theme')) {
        if (!/^html\[data-theme=(?:"light"|light)\]$/.test(rule.selectorText)) throw Error(rule.selectorText);
        found = true;
        for (const key of rule.style) {
          const value = rule.style.getPropertyValue(key).trim();
          // Lightning CSS expands color-scheme into these light-dark() sentinels.
          if ((key === '--lightningcss-light' && value === 'initial') || (key === '--lightningcss-dark' && value === '')) continue;
          if (!(key === 'color-scheme' && value === 'light') && !(key.startsWith('--') && CSS.supports('color', value))) throw Error(`${key}: ${value}`);
        }
      }
      if (rule.cssRules) walk(rule.cssRules);
      if (rule.styleSheet) walk(rule.styleSheet.cssRules);
    }
  }
  for (const sheet of document.styleSheets) walk(sheet.cssRules);
  if (!found) throw Error('Missing built palette');
}

// Keep the baseline inside this document; reloading or replacing nodes cannot pass.
function snapshot(compare) {
  const nodes = [...document.querySelectorAll('html,body,body *')].filter(el => !el.closest('button svg *'));
  function record(el) {
    const state = { rect: JSON.stringify(el.getBoundingClientRect()), text: el.textContent };
    state.attributes = JSON.stringify([...el.attributes].filter(a => !(el === document.documentElement && a.name === 'data-theme') && !(el.matches('header button:has(svg)') && a.name === 'aria-label')).map(a => [a.name, a.value]));
    for (const pseudo of [null, '::before', '::after']) {
      const cs = getComputedStyle(el, pseudo);
      for (const key of ['font-family', 'font-size', 'font-weight', 'font-style', 'line-height', 'letter-spacing', 'word-spacing', 'text-wrap', 'white-space', 'display', 'visibility', 'position', 'inset', 'width', 'height', 'padding', 'margin', 'gap', 'border-width', 'border-radius', 'grid-template-columns', 'align-items', 'transform', 'opacity', 'filter', 'backdrop-filter', 'mask-image', 'background-image', 'background-size', 'background-position', 'background-repeat', 'content', 'clip-path']) {
        const v = cs.getPropertyValue(key);
        // Keep gradient types/stops, masks, filters, alpha/opacity properties and every metric.
        state[`${pseudo || ''}/${key}`] = v.includes('rgb') && !key.includes('filter') ? v.replace(/rgba?\([^)]*\)/g, '<color>') : v;
      }
    }
    return state;
  }
  const view = [location.href, history.length, scrollX, scrollY, document.documentElement.scrollHeight];
  if (!compare) {
    window.baseline = { nodes, styles: nodes.map(record), focus: document.activeElement, view };
    return;
  }
  const old = window.baseline;
  if (document.activeElement !== old.focus || JSON.stringify(view) !== JSON.stringify(old.view)) throw Error(`focus/navigation/scroll changed: ${view} vs ${old.view}`);
  if (nodes.length !== old.nodes.length) throw Error('DOM size changed');
  nodes.forEach((node, i) => {
    if (node !== old.nodes[i]) throw Error(`Replaced ${node.tagName} #${i}`);
    const now = record(node);
    for (const [key, value] of Object.entries(now)) {
      if (value !== old.styles[i][key]) throw Error(`${node.tagName}.${node.className} ${key}: ${old.styles[i][key]} -> ${value}`);
    }
  });
}

const browser = await chromium.launch({ args: ['--disable-gpu'] });
try {
  for (const width of [390, 1440]) for (const lang of ['zh', 'en']) {
    const ctx = await browser.newContext({ viewport: { width, height: 900 }, colorScheme: 'light' });
    const page = await ctx.newPage();
    const devtools = await ctx.newCDPSession(page);
    await devtools.send('DOM.enable');
    await devtools.send('CSS.enable');
    async function headingFonts() {
      const { root } = await devtools.send('DOM.getDocument');
      const { nodeId } = await devtools.send('DOM.querySelector', { nodeId: root.nodeId, selector: 'h1' });
      const { fonts } = await devtools.send('CSS.getPlatformFontsForNode', { nodeId });
      assert.ok(fonts.length, 'Expected actual rendered glyphs');
      return fonts;
    }
    await page.addInitScript(l => localStorage.setItem('jnify-lang', l), lang);
    // Isolate the download page from changes in the live release feed.
    await page.route('**/api/releases**', route => route.fulfill({ status: 503, body: '{}' }));
    const mode = () => page.locator('html').getAttribute('data-theme');
    const button = page.locator('header button').last();
    for (const path of ['/', '/features', '/download', '/about', '/privacy', '/terms', '/auth/verify']) {
      await page.goto(origin + path);
      await button.waitFor();
      assert.equal(await mode(), 'dark');
      assert.equal(await page.locator('html').getAttribute('lang'), lang === 'zh' ? 'zh-CN' : 'en');
      await page.evaluate(() => document.fonts.ready);
      await page.evaluate(audit);
      if (path === '/') assert.deepEqual(await page.locator('h1').evaluate(el => {
        const s = getComputedStyle(el); return [s.fontFamily.includes('Sora'), s.fontSize, s.fontWeight];
      }), [true, width === 390 ? '48px' : '86.4px', '500']);
      const shot = async theme => {
        if (output && ['/', '/features'].includes(path)) await page.screenshot({ path: `${output}/${width}-${lang}-${path === '/' ? 'home' : 'features'}-${theme}.png` });
      };
      await button.hover();
      await page.locator('header a').first().evaluate(el => el.focus());
      await shot('dark');
      // Non-default focus must survive a pointer click; the sticky header stays in view.
      await page.evaluate(() => window.scrollTo({ top: 64, behavior: 'instant' }));
      await page.evaluate(snapshot, false);
      const fonts = await headingFonts();
      const ink = await page.locator('h1').evaluate(el => getComputedStyle(el).color);
      await button.click();
      assert.equal(await mode(), 'light');
      assert.notEqual(await page.locator('h1').evaluate(el => getComputedStyle(el).color), ink);
      await page.evaluate(snapshot, true);
      assert.deepEqual(await headingFonts(), fonts);
      await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
      await shot('light');
      await page.reload();
      assert.equal(await mode(), 'light');
      await page.locator('header a[href="/features"]').click();
      assert.equal(await mode(), 'light');
      await button.focus();
      await button.press('Enter');
      assert.equal(await mode(), 'dark');
      assert.equal(await button.evaluate(el => el === document.activeElement), true);
      console.log(`PASS ${width} ${lang} ${path}`);
    }
    await page.goto(origin + '/morning');
    await page.waitForURL(origin + '/');
    assert.equal(await mode(), 'dark');
    await page.evaluate(() => localStorage.setItem('jellit.theme.v1', 'morning'));
    await page.reload();
    assert.equal(await mode(), 'light');
    assert.equal(await page.evaluate(() => localStorage.getItem('jellit.theme.v1')), 'light');
    await ctx.close();
  }
} finally { await browser.close(); }
