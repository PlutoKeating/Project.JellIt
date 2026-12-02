// Optional full browser check: see src/releases/README.md. No production host is contacted.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { releaseRuntime } from './helpers/release-runtime.mjs';
import fixture from './fixtures/release-channels.json' with { type: 'json' };

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const { mf, outbound, seed, bucket } = await releaseRuntime();
let browser;
try {
  await seed();
  const { origin } = await mf.ready;
  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const blocked = [];
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) { blocked.push(url.href); return route.abort(); }
    // Only static Pages files are supplied by the harness; pass all API calls through to workerd.
    if (url.pathname === '/download') return route.fulfill({ path: '../website/dist/index.html' });
    if (url.pathname.startsWith('/assets/')) return route.fulfill({ path: `../website/dist${url.pathname}` });
    return route.continue();
  });
  await page.goto(`${origin}/download`);
  async function clickAPK(slot) {
    const link = page.getByRole('link', { name: /app-release\.apk/ });
    const dest = `/api/releases/files/${slot.version}/app-release.apk`;
    assert.equal(await link.getAttribute('href'), dest);
    const [download] = await Promise.all([page.waitForEvent('download'), link.click()]);
    assert.equal(download.url(), `${origin}${dest}`);
    assert.equal(createHash('sha256').update(await readFile(await download.path())).digest('hex'), slot.files[0].sha256);
  }
  await clickAPK(fixture.stable);
  if (process.env.RELEASE_SCREENSHOT) await page.screenshot({ path: process.env.RELEASE_SCREENSHOT, fullPage: true });
  await page.getByRole('button', { name: '预览版' }).click();
  await clickAPK(fixture.preview);
  await bucket.delete('files/v0.2.0/app-release.apk');
  await page.reload();
  await page.getByText(/稳定版暂无可安装的 APK，本次提供预览版 v0.3.0/).waitFor();
  await clickAPK(fixture.preview);
  assert.deepEqual(blocked, []);
  assert.deepEqual(outbound, []);
  console.log('Browser → workerd → local R2: stable, explicit preview, announced preview fallback: 3 byte-verified APK fixtures; external requests: 0.');
} finally {
  await browser?.close();
  await mf.dispose();
}
