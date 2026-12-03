// Exercise the Git Builds bundle and its actual bindings, with no remote state.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {mkdir,mkdtemp,rm,symlink,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {publishToAPI} from './release-api/runner.mjs';
import fixture from '../test/fixtures/release-channels.json' with {type:'json'};

export async function checkReleaseAPI(origin,{RELEASES:bucket,JELLIT_OBJECTS:business}) {
  assert.equal(new URL(origin).hostname,'127.0.0.1');
  const prefix='/api/internal/releases', channelsURL=origin+'/api/releases/channels';
  const root=await mkdtemp(join(tmpdir(),'jellit-api-batches-'));
  const cleanup=[()=>rm(root,{recursive:true,force:true})];
  const privateCall=(op,method,token,extra={})=>fetch(origin+prefix+op,{method,...extra,headers:{authorization:'Bearer '+token,...extra.headers}});
  try {
    assert.equal((await fetch(origin+prefix+'/state')).status,403);
    assert.equal((await privateCall('/begin','POST','local-maintainer')).status,403);
    assert.equal((await privateCall('/withdraw','POST','local-ci')).status,403);
    for(const path of ['/v1/items','/admin/api/meta']) assert.equal((await fetch(origin+path,{headers:{authorization:'Bearer local-ci'}})).status,401);
    assert.equal((await fetch(origin+'/begin',{method:'POST'})).status,404);
    // Business bucket is not a fallback. Nor may the staged release change its contents.
    await business.put('channels.json','business sentinel');
    assert.equal((await fetch(channelsURL)).status,503);
    const signed=process.env.JELLIT_SIGNED_SAMPLES;
    const tags=['v0.1.5','v0.2.0','v0.3.0'];
    let calls=[];
    const ci={JELLIT_PUBLISH_ORIGIN:'https://release.test',JELLIT_PUBLISH_TOKEN:'local-ci'};
    const transport=(url,init)=>{
      const dest=new URL(url);assert.equal(dest.origin,'https://release.test');assert.ok(dest.pathname.startsWith(prefix+'/'));
      assert.equal(init.redirect,'error');calls.push([init.method,dest.pathname]);
      if(dest.pathname.endsWith('/clean/3')) throw Error('interrupted before sweep');
      return fetch(origin+dest.pathname,init);
    };
    for(const [i,tag] of tags.entries()) {
      const dir=join(root,tag);await mkdir(dir);
      let release;
      if(signed){
        const pubspec=join(dir,'pubspec.yaml');
        await writeFile(pubspec,execFileSync('git',['show',`${tag}:frontend/pubspec.yaml`]));
        for(const f of fixture.preview.files) await symlink(join(signed,tag,f.name),join(dir,f.name));
        release=JSON.parse(execFileSync('python3',['-B','scripts/releases/verify.py',tag,pubspec,join(dir,'app-release.apk'),join(dir,'app-release.aab')]));
      }else{
        release={...fixture.preview,version:tag,sequence:i+4,files:[]};
        for(const f of fixture.preview.files){
          const buf=Buffer.from(`${tag}:${f.name}`);await writeFile(join(dir,f.name),buf);
          release.files.push({...f,size:buf.length,sha256:createHash('sha256').update(buf).digest('hex')});
        }
      }
      assert.deepEqual([release.version,release.sequence],[tag,i+4]);
      await writeFile(join(dir,'release.json'),JSON.stringify(release));
      const publish=()=>publishToAPI(dir,{...ci,GITHUB_REF_NAME:tag},transport);
      if(i===2) await assert.rejects(publish(),/interrupted before sweep/);
      else await publish();
      if(i===1){calls=[];await publish();assert.deepEqual(calls,[['POST',prefix+'/begin'],['POST',prefix+'/'+tag+'/clean/2']]);}
    }
    const channels=await(await fetch(channelsURL)).json();
    assert.deepEqual([channels.generation,channels.stable.version,channels.preview.version],[3,'v0.2.0','v0.3.0']);
    if(process.env.RELEASE_CHANNELS_EVIDENCE) await writeFile(process.env.RELEASE_CHANNELS_EVIDENCE,JSON.stringify(channels,null,2));
    const publicKeys=[];
    for(const slot of [channels.stable,channels.preview]) for(const f of slot.files){
      assert.equal(f.purpose,'install');assert.equal(f.name,'app-release.apk');
      const key=`files/${slot.version}/${f.name}`;publicKeys.push(key);
      const obj=await bucket.head(key);assert.equal(obj.size,f.size);assert.equal(Buffer.from(obj.checksums.sha256).toString('hex'),f.sha256);
      const res=await fetch(origin+'/api/releases/'+key);assert.equal(res.status,200);
      const hash=createHash('sha256');for await(const chunk of res.body) hash.update(chunk);
      assert.equal(hash.digest('hex'),f.sha256);console.log(`same-origin ${key} ${f.size} ${f.sha256}`);
    }
    for(const version of ['v0.2.0','v0.3.0']){
      const key=`files/${version}/app-release.aab`;
      assert.ok(await bucket.head(key));
      const denied=await fetch(origin+'/api/releases/'+key);
      assert.equal(denied.status,403);
      assert.deepEqual(await denied.json(),{detail:'Play-upload asset is not available for direct download'});
    }
    assert.equal((await bucket.list({prefix:'files/'})).objects.length,6);
    const page=process.env.PLAYWRIGHT_MODULE ? await (await import('../test/helpers/signed-download-page.mjs')).signedPage(fn=>cleanup.push(fn),origin,channels) : null;
    const state=await(await privateCall('/state','GET','local-maintainer')).json();
    assert.equal((await privateCall('/withdraw','POST','local-maintainer',{headers:{'if-match':state.etag},body:JSON.stringify({generation:3,version:'v0.2.0'})})).status,200);
    const key='files/v0.2.0/app-release.apk';assert.ok(await bucket.head(key));
    for(const init of [{},{method:'HEAD'},{headers:{range:'bytes=0-4'}},{headers:{'if-none-match':'*'}}]) assert.equal((await fetch(origin+'/api/releases/'+key,init)).status,404);
    assert.equal((await privateCall('/v0.3.0/commit','POST','local-ci')).status,409);
    assert.equal((await privateCall('/v0.3.0/clean/3','POST','local-ci')).status,409);
    assert.equal((await privateCall('/gc','POST','local-ci',{headers:{'if-match':state.etag},body:JSON.stringify({generation:3})})).status,412);
    const withdrawn=await(await privateCall('/state','GET','local-ci')).json();
    if(signed) await (await import('../test/helpers/release-gc-cli.mjs')).gcCLI(root,origin);
    else {
      calls=[];await publishToAPI('--gc',ci,transport);
      assert.deepEqual(calls,[['GET',prefix+'/state'],['POST',prefix+'/gc']]);
    }
    assert.deepEqual(await(await privateCall('/state','GET','local-ci')).json(),withdrawn);
    assert.deepEqual((await bucket.list({prefix:'files/'})).objects.map(o=>o.key),[
      ...publicKeys,
      'files/v0.2.0/app-release.aab','files/v0.3.0/app-release.aab',
    ].sort());
    await page?.withdrawn();
    const next=await(await fetch(channelsURL)).json();assert.equal(next.generation,4);assert.deepEqual(next.stable.files,[]);
    next.preview.files[0].sha256='0'.repeat(64);await bucket.put('channels.json',JSON.stringify(next));
    const bad=await fetch(channelsURL);assert.equal(bad.status,503);assert.match(bad.headers.get('cache-control'),/no-store/);
    await page?.unavailable();
    assert.deepEqual((await business.list()).objects.map(o=>o.key),['channels.json']);
    assert.equal(await(await business.get('channels.json')).text(),'business sentinel');
    console.log('Git Builds config: same API + dedicated R2; four private files after GC, public APK-only index, AAB denied, retry without PUT, withdrawn old URL 404, stale commit 409, digest mismatch 503.');
  } finally {for(const release of cleanup.reverse()) await release()}
}
