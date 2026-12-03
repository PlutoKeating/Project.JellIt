import { test } from 'vitest';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { fileURLToPath } from 'node:url';
import { readFile, mkdtemp, writeFile, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fixture from '../../test/fixtures/release-channels.json' with {type:'json'};

async function runtime(t, park, tokens={publish:'local-test-only',withdraw:'local-withdraw'}) {
  const bundle=await build({stdin:{contents:`import writer from './writer.ts'; import reader from '../../src/index.ts';
    export default {async fetch(r,e,c){${park ? `if(r.headers.has('x-test-park')){
      const b=e.RELEASES;return writer.fetch(r,{...e, RELEASES:{get:(...a)=>b.get(...a),head:(...a)=>b.head(...a),delete:(...a)=>b.delete(...a),
        put:async(...a)=>{await e.GATE.fetch('https://gate.invalid/');return b.put(...a)}}});}` : ''}
    return new URL(r.url).pathname.startsWith('/api/releases/') ? reader.fetch(r,e,c) : writer.fetch(r,e,c)}}`,
    resolveDir:fileURLToPath(new URL('.',import.meta.url))},bundle:true,write:false,format:'esm',external:['node:*','cloudflare:*']});
  const mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:bundle.outputFiles[0].text,compatibilityDate:'2026-08-01',
    compatibilityFlags:['nodejs_compat'],bindings:{PUBLISH_TOKEN:tokens.publish,WITHDRAW_TOKEN:tokens.withdraw},serviceBindings:park ? {GATE:park} : {},r2Buckets:['RELEASES'],outboundService(){throw Error('unexpected outbound')}}));
  t.onTestFinished(()=>mf.dispose());
  const {origin}=await mf.ready;
  return {mf,origin,bucket:await mf.getR2Bucket('RELEASES'),send:(p,init={})=>fetch(origin+p,{...init,redirect:'error',headers:{authorization:'Bearer local-test-only',...init.headers}})};
}

test('writer fails closed when publish and withdrawal credentials are the same', async t => {
  const {mf,origin,bucket}=await runtime(t,undefined,{publish:'same-token',withdraw:'same-token'});
  await bucket.put('channels.json',JSON.stringify(fixture));
  for (const [path,method] of [['/state','GET'],['/begin','POST'],['/withdraw','POST'],['/gc','POST']]) {
    const response=await mf.dispatchFetch(origin+path,{method,headers:{authorization:'Bearer same-token'},body:method==='POST'?'{}':undefined});
    assert.equal(response.status,403,path);
  }
});

test('runner to isolated writer: CAS, interrupted uploads, lost commit reply, late retry and fenced collection', async t => {
  const { publish } = await import('./runner.mjs');
  const {mf,bucket,origin,send}=await runtime(t);
  const dir = await mkdtemp(join(tmpdir(),'jellit-artifacts-'));
  t.onTestFinished(() => rm(dir,{recursive:true,force:true}));
  const [a,b,c,d] = await Promise.all(['v0.2.0','v0.3.0','v0.1.9','v0.1.8'].map(async(version,i) => {
    const folder=join(dir,version); await mkdir(folder);
    const files=[];
    for(const f of fixture.preview.files){
      const bytes=Buffer.from(`${version}:${f.name}`); await writeFile(join(folder,f.name),bytes);
      files.push({...f,size:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')});
    }
    return {...fixture.preview,sequence:5+i,version,files};
  }));
  const run=(r,transport=send)=>publish(r,join(dir,r.version),transport);
  const index=async()=>(await bucket.get('channels.json')).json();
  assert.equal((await mf.dispatchFetch(origin+'/begin',{method:'POST'})).status,403);
  await run(a); await run(b);
  await assert.rejects(run(c,async(path,init)=>{if(path.endsWith('.aab')) throw Error('upload interrupted');return send(path,init)}),/interrupted/);
  assert.equal((await index()).preview.version,b.version);
  assert.ok(await bucket.head(`files/${c.version}/app-release.apk`));
  await assert.rejects(run(c,async(path,init)=>{const res=await send(path,init);if(path.endsWith('/commit') && res.ok) throw Error('lost commit reply');return res}),/lost commit/);
  const committed=await index(); assert.deepEqual([committed.generation,committed.stable,committed.preview],[3,b,c]);
  await run(c); assert.deepEqual(await index(),committed);
  assert.equal((await bucket.list({prefix:'files/'})).objects.length,4);
  for(const r of [b,c]) for(const f of r.files){
    const obj=await bucket.get(`files/${r.version}/${f.name}`);
    assert.equal(Buffer.from(obj.checksums.sha256).toString('hex'),f.sha256);
    assert.deepEqual(Buffer.from(await obj.arrayBuffer()),await readFile(join(dir,r.version,f.name)));
  }
  await assert.rejects(run(a),/409/);
  const altered={...c,files:c.files.map(f=>({...f,sha256:'0'.repeat(64)}))};
  assert.equal((await send('/begin',{method:'POST',body:JSON.stringify(altered)})).status,409);
  const apkPath=join(dir,c.version,'app-release.apk'),original=await readFile(apkPath);
  await writeFile(apkPath,Buffer.alloc(original.length));
  await assert.rejects(run(c),/artifact digest mismatch/);
  await writeFile(apkPath,original);
  // Two prepared releases race the same generation. A stale cleanup and CAS cannot touch the winner.
  const e={...d,version:'v0.1.7',sequence:9};
  assert.equal((await send('/begin',{method:'POST',body:JSON.stringify(e)})).status,200);
  assert.equal((await send(`/${e.version}/app-release.apk`,{method:'PUT',body:await readFile(join(dir,d.version,'app-release.apk'))})).status,200);
  await run(c); // current-generation cleanup also preserves a concurrent, unfinished candidate
  assert.ok(await bucket.head(`files/${e.version}/app-release.apk`));
  await run(d);
  assert.equal((await send(`/${e.version}/commit`,{method:'POST'})).status,409);
  assert.equal((await send(`/${c.version}/clean/3`,{method:'POST'})).status,409);
  assert.equal((await index()).preview.version,d.version);
  assert.equal((await bucket.list({prefix:'files/'})).objects.length,4);
  const missing=`files/${d.version}/app-release.aab`;
  await bucket.delete(missing);
  await assert.rejects(run(d),/409/); // do not announce successful cleanup when the active batch is damaged
  await bucket.put(missing,await readFile(join(dir,d.version,'app-release.aab')),{sha256:d.files[1].sha256});
  await bucket.put('files/v9.9.9/app-release.apk','unowned');
  await assert.rejects(run(d),/409/); // unknown ownership: neither delete nor claim clean
  assert.equal(await(await bucket.get('files/v9.9.9/app-release.apk')).text(),'unowned');
});

test('upload already in flight when another release commits cannot leave a retired file after cleanup',async t=>{
  // Pause just before the real R2 PUT, after the old request checked its receipt.
  const parked=Promise.withResolvers(), go=Promise.withResolvers();
  const {send,bucket}=await runtime(t,async()=>{parked.resolve();await go.promise;return new Response(null)});
  const a=fixture.stable,b=fixture.preview;
  for(const r of [a,b]) assert.equal((await send('/begin',{method:'POST',body:JSON.stringify(r)})).status,200);
  const old=send(`/${a.version}/app-release.apk`,{method:'PUT',headers:{'x-test-park':'1'},body:`${a.version}:apk`});
  await parked.promise;
  try {
    for(const f of b.files) assert.equal((await send(`/${b.version}/${f.name}`,{method:'PUT',body:`${b.version}:${f.name.slice(-3)}`})).status,200);
    assert.equal((await send(`/${b.version}/commit`,{method:'POST'})).status,200);
    assert.equal((await send(`/${b.version}/clean/1`,{method:'POST'})).status,200);
  } finally {go.resolve()}
  assert.equal((await old).status,409);
  assert.equal(await bucket.head(`files/${a.version}/app-release.apk`),null);
  assert.equal((await bucket.list({prefix:`files/${b.version}/`})).objects.length,2);
});

test('two complete candidates race the same conditional write: only the winner advances',async t=>{
  const {send,bucket}=await runtime(t);
  const prepare=async r=>{
    assert.equal((await send('/begin',{method:'POST',body:JSON.stringify(r)})).status,200);
    for(const f of r.files) assert.equal((await send(`/${r.version}/${f.name}`,{method:'PUT',body:`${r.version}:${f.name.slice(-3)}`})).status,200);
  };
  const commit=r=>send(`/${r.version}/commit`,{method:'POST'});
  const a=fixture.stable,b=fixture.preview;
  await Promise.all([prepare(a),prepare(b)]);
  const result=await Promise.all([commit(a),commit(b)]);
  assert.deepEqual(result.map(x=>x.status).sort(),[200,409]);
  const winner=result[0].ok?a:b, loser=result[0].ok?b:a;
  assert.equal((await commit(loser)).status,409);
  assert.equal((await send(`/${winner.version}/clean/1`,{method:'POST'})).status,200);
  assert.deepEqual(await(await bucket.get('channels.json')).json(),{schemaVersion:1,product:'jellit',generation:1,stable:null,preview:winner});
  const objects=(await bucket.list({prefix:'files/'})).objects;
  assert.deepEqual(objects.map(x=>x.key),winner.files.map(f=>`files/${winner.version}/${f.name}`).sort());
});

test('2 -> 3 withdrawal: original producer receipt cannot replay; reader refuses exact/conditional/ranged requests',async t=>{
  const {publish}=await import('./runner.mjs');
  const {send,bucket,origin}=await runtime(t);
  const folder=await mkdtemp(join(tmpdir(),'jellit-withdraw-'));t.onTestFinished(()=>rm(folder,{recursive:true,force:true}));
  for(const r of [fixture.stable,fixture.preview]){
    for(const f of r.files) await writeFile(join(folder,f.name),`${r.version}:${f.name.slice(-3)}`);
    await publish(r,folder,send);
  }
  const r=fixture.preview,url=origin+`/api/releases/files/${r.version}/app-release.apk`;
  const before=await fetch(url);assert.equal(before.status,200);const fileETag=before.headers.get('etag');assert.ok(fileETag);await before.arrayBuffer();
  const intent=await(await bucket.get(`publisher/${r.version}.json`)).json();assert.equal(intent.generation,1);assert.ok(intent.base);
  const state=await(await send('/state')).json();assert.equal(state.generation,2);
  const withdraw=(etag,authorization='Bearer local-withdraw')=>send('/withdraw',{method:'POST',headers:{'if-match':etag,authorization},body:JSON.stringify({generation:2,version:r.version})});
  assert.equal((await withdraw(state.etag,'Bearer local-test-only')).status,403);
  // Correct logical generation but stale ETag cannot authorize withdrawal.
  assert.equal((await withdraw(`"${intent.base}"`)).status,412);
  assert.deepEqual(await(await send('/state')).json(),state);
  assert.equal((await withdraw(state.etag)).status,200);
  // Control: Miniflare R2 actually refuses a previously valid If-Match on PUT.
  assert.equal(await bucket.put('channels.json','stale index',{onlyIf:{etagMatches:state.etag.slice(1,-1)}}),null);
  assert.equal((await(await send('/state')).json()).generation,3);
  assert.equal((await send(`/${r.version}/commit`,{method:'POST'})).status,409);
  await assert.rejects(publish(r,folder,send),/409/);
  assert.equal((await send(`/${r.version}/clean/2`,{method:'POST'})).status,409);
  assert.ok(await bucket.head(`files/${r.version}/app-release.apk`)); // not a physical 404 masking rollback
  for(const init of [{},{method:'HEAD'},{headers:{range:'bytes=0-2'}},{headers:{'if-none-match':fileETag}}]){
    const denied=await fetch(url,init);assert.equal(denied.status,404);assert.equal((await denied.text()).includes(`${r.version}:apk`),false);
  }
  const fresh={...r,version:'v0.4.0',sequence:7};
  await publish(fresh,folder,send);
  assert.equal((await send(`/${r.version}/clean/2`,{method:'POST'})).status,409);
  for(const f of fresh.files) assert.equal((await bucket.head(`files/${fresh.version}/${f.name}`)).size,f.size);
  assert.equal((await fetch(url)).status,404);
});

test('standalone GC after withdrawal retires A without replaying C or collecting the next candidate',async t=>{
  const {send,bucket,origin}=await runtime(t);
  const runner=await import('./runner.mjs');
  const [a,b,c,d]=[fixture.stable,fixture.preview,...[7,8].map(n=>({...fixture.preview,version:`v1.0.${n}`,sequence:n}))];
  const put=async(r,source=r,limit=2)=>{
    assert.equal((await send('/begin',{method:'POST',body:JSON.stringify(r)})).status,200);
    for(const f of r.files.slice(0,limit)) assert.equal((await send(`/${r.version}/${f.name}`,{method:'PUT',body:`${source.version}:${f.name.slice(-3)}`})).status,200);
  };
  for(const r of [a,b,c]){
    await put(r,r===c?b:r);
    assert.equal((await send(`/${r.version}/commit`,{method:'POST'})).status,200);
  }
  const state=async()=> (await send('/state')).json();
  const before=await state();
  assert.equal((await send('/withdraw',{method:'POST',headers:{authorization:'Bearer local-withdraw','if-match':before.etag},body:JSON.stringify({generation:3,version:b.version})})).status,200);
  const after=await state();assert.equal(after.generation,4);
  assert.equal((await send(`/${c.version}/clean/3`,{method:'POST'})).status,409);
  await put(d,b,1);
  const assertHidden=async()=>{
    for(const r of [a,b,d]) for(const init of [{},{method:'HEAD'},{headers:{range:'bytes=0-1'}}]){
      assert.equal((await fetch(`${origin}/api/releases/files/${r.version}/app-release.apk`,init)).status,404);
    }
  };
  await assertHidden();
  for(const f of a.files) assert.ok(await bucket.head(`files/${a.version}/${f.name}`));
  const gc=({etag,generation})=>send('/gc',{method:'POST',headers:{'if-match':etag},body:JSON.stringify({generation})});
  assert.equal((await gc(before)).status,412);
  for(let i=0;i<2;i++){
    await runner.collectGarbage(send);
    assert.deepEqual(await state(),after);
    for(const f of a.files) assert.equal(await bucket.head(`files/${a.version}/${f.name}`),null);
    assert.ok(await bucket.head(`files/${d.version}/app-release.apk`));
    assert.equal((await fetch(`${origin}/api/releases/files/${c.version}/app-release.apk`)).status,200);
  }
  assert.equal((await send(`/${b.version}/commit`,{method:'POST'})).status,409);
  await assertHidden();
});

// Opt-in: the public signed tag assets are never checked into the repository.
test.skipIf(!process.env.JELLIT_SIGNED_SAMPLES)('verify and publish three historical signed releases; read back every native checksum and byte',async t=>{
  const {execFileSync}=await import('node:child_process');
  const {publish}=await import('./runner.mjs');
  const base=process.env.JELLIT_SIGNED_SAMPLES;
  const {send,bucket}=await runtime(t);
  const tool=fileURLToPath(new URL('./verify.py',import.meta.url));
  const work=await mkdtemp(join(tmpdir(),'jellit-signed-'));t.onTestFinished(()=>rm(work,{recursive:true,force:true}));
  for (const [i,tag] of ['v0.1.5','v0.2.0','v0.3.0'].entries()) {
    const pub=execFileSync('git',['show',`${tag}:frontend/pubspec.yaml`]);
    await writeFile(join(work,'pubspec.yaml'),pub);
    const args=[tool,tag,join(work,'pubspec.yaml'),join(base,tag,'app-release.apk'),join(base,tag,'app-release.aab')];
    const r=JSON.parse(execFileSync('python3',args,{encoding:'utf8'}));
    assert.deepEqual([r.sequence,r.version],[i+4,tag]);
    await publish(r,join(base,tag),send);
    for(const f of r.files){
      const o=await bucket.get(`files/${tag}/${f.name}`);
      assert.equal(Buffer.from(o.checksums.sha256).toString('hex'),f.sha256);
      assert.deepEqual(Buffer.from(await o.arrayBuffer()),await readFile(join(base,tag,f.name)));
    }
    if(i===2){
      assert.throws(()=>execFileSync('python3',[...args.slice(0,-1),join(base,'v0.2.0','app-release.aab')],{stdio:'pipe'}));
      assert.deepEqual((await bucket.list({prefix:'files/'})).objects.map(o=>o.key.split('/')[1]),['v0.2.0','v0.2.0','v0.3.0','v0.3.0']);
    }
  }
},120000);
