// Optional signed-batch check. Only Pages' built HTML/assets are supplied by the
// harness. All channel reads and file downloads go to the actual API entrypoint.
import assert from 'node:assert/strict';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';

export async function signedPage(onCleanup,origin,channels) {
  const {chromium}=await import(process.env.PLAYWRIGHT_MODULE);
  const browser=await chromium.launch(); onCleanup(()=>browser.close());
  const page=await browser.newPage({viewport:{width:390,height:844}});
  let documents=0; const blocked=[];
  await page.route('**/*',route=>{
    const {origin:host,pathname}=new URL(route.request().url());
    if(host!==origin){blocked.push(host);return route.abort()}
    if(pathname==='/download'){documents++;return route.fulfill({path:'../website/dist/index.html'})}
    if(pathname.startsWith('/assets/')) return route.fulfill({path:'../website/dist'+pathname});
    return route.continue();
  });
  await page.goto(origin+'/download');
  const apk=page.getByRole('link',{name:/app-release\.apk/});
  async function download(slot){
    const path=`/api/releases/files/${slot.version}/app-release.apk`;
    assert.equal(await apk.getAttribute('href'),path);
    const [d]=await Promise.all([page.waitForEvent('download'),apk.click()]);
    assert.equal(d.url(),origin+path);
    const hash=createHash('sha256'); for await(const chunk of createReadStream(await d.path())) hash.update(chunk);
    assert.equal(hash.digest('hex'),slot.files.find(f=>f.purpose==='install').sha256);
    await d.delete();
  }
  await download(channels.stable);
  await page.getByRole('button',{name:'预览版'}).click(); await download(channels.preview);
  await page.getByRole('button',{name:'稳定版'}).click();
  return {
    async withdrawn(){
      await page.getByRole('button',{name:'刷新渠道'}).click();
      await page.getByText(/稳定版暂无可安装的 APK，本次提供预览版 v0.3.0/).waitFor();
      await download(channels.preview);
    },
    async unavailable(){
      await page.getByRole('button',{name:'刷新渠道'}).click();
      await page.getByRole('alert').waitFor();
      assert.equal(await page.locator('a[download]').count(),0);
      assert.deepEqual(blocked,[]);assert.equal(documents,1);
      console.log('Signed APK browser downloads: stable, preview, withdrawn stable → announced preview; wrong digest → no links. One document, no external requests.');
    },
  };
}
