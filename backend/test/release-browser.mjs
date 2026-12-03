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
  let documents = 0;
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) { blocked.push(url.href); return route.abort(); }
    // Only static Pages files are supplied by the harness; pass all API calls through to workerd.
    if (url.pathname === '/download') {
      documents++;
      return route.fulfill({ path: '../website/dist/index.html' });
    }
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
  await page.getByRole('button', { name: '稳定版' }).click();
  const stale = await page.getByRole('link', { name: /app-release\.apk/ }).getAttribute('href');
  const stable = { ...fixture.stable, files: fixture.stable.files.slice(1) };
  await bucket.put('channels.json', JSON.stringify({ ...fixture, generation: 3, stable }));
  assert.equal(await page.evaluate(async href => (await fetch(href)).status, stale), 404);
  await page.getByRole('button', { name: '刷新渠道' }).click({ timeout: 3000 });
  await page.getByText(/稳定版暂无可安装的 APK，本次提供预览版 v0.3.0/).waitFor();
  await clickAPK(fixture.preview);
  assert.equal(await page.locator('a[href$=".aab"]').count(),0);
  const archived=await page.evaluate(async()=>{
    const r=await fetch('/api/releases/files/v0.2.0/app-release.aab');
    return {status:r.status,body:await r.json()};
  });
  assert.deepEqual(archived,{status:403,body:{detail:'Play-upload asset is not available for direct download'}});
  async function expectUnavailable(button) {
    const [response] = await Promise.all([
      page.waitForResponse(r => r.url() === `${origin}/api/releases/channels`),
      page.getByRole('button', { name: button }).click(),
    ]);
    assert.equal(response.status(), 503);
    assert.match(response.headers()['cache-control'], /no-store/);
    await page.getByRole('alert').waitFor();
    assert.equal(await page.locator('a[download]').count(), 0);
  }
  // Preview is intact in both cases. A broken promise in the index must never authorize fallback.
  const wrong = structuredClone(fixture);
  wrong.generation = 4;
  wrong.stable.files[0].sha256 = '0'.repeat(64);
  await bucket.put('channels.json', JSON.stringify(wrong));
  await expectUnavailable('刷新渠道');
  await bucket.put('channels.json', JSON.stringify({ ...fixture, generation: 5 }));
  await bucket.delete('files/v0.2.0/app-release.apk');
  await expectUnavailable('重试');
  assert.deepEqual(blocked, []);
  assert.deepEqual(outbound, []);
  assert.equal(documents, 1);
  console.log('Browser → workerd → R2: withdrawn stable APK → announced preview; AAB direct request → 403; listed APK with wrong SHA or missing object → 503 no-store, no download links. 3 APK hashes verified; 1 document; 0 external requests.');
} finally {
  await browser?.close();
  await mf.dispose();
}
