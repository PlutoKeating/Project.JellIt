import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { isChannels } from '../../src/releases/contract.ts';

// Accept only the checked build manifest; both publishers consume the same v4 artifact.
export async function publish(release, folder, send) {
  if (!isChannels({schemaVersion:1,product:'jellit',generation:1,stable:null,preview:release}) || release?.files.length !== 2) throw Error('invalid release');
  const batch=new Map();
  for (const f of release.files) {
    const bytes=await readFile(join(folder,f.name));
    if (bytes.length !== f.size || createHash('sha256').update(bytes).digest('hex') !== f.sha256) throw Error(`artifact digest mismatch: ${f.name}`);
    batch.set(f.name,bytes);
  }
  async function call(path,method,body) {
    const res=await send(path,{method,body});
    if (!res.ok) throw Error(`${path}: HTTP ${res.status}`);
    return res.json();
  }
  let {committed}=await call('/begin','POST',JSON.stringify(release));
  if (committed === null) {
    for (const f of release.files) {
      const {verified}=await call(`/${release.version}/${f.name}`,'PUT',batch.get(f.name));
      if (verified !== f.sha256) throw Error(`unverified ${f.name}`);
    }
    ({committed}=await call(`/${release.version}/commit`,'POST'));
  }
  if (!Number.isSafeInteger(committed) || committed < 1) throw Error('missing committed generation');
  console.log(`channels committed: generation ${committed}`);
  const {cleaned}=await call(`/${release.version}/clean/${committed}`,'POST');
  if (cleaned !== committed) throw Error('cleanup not confirmed');
  console.log(`cleanup confirmed: generation ${cleaned}`);
}

if (import.meta.main) {
  const folder=process.argv[2];
  const origin=new URL(process.env.JELLIT_PUBLISH_ORIGIN);
  if(origin.protocol !== 'https:' || !process.env.JELLIT_PUBLISH_TOKEN) throw Error('private HTTPS writer required');
  const manifest=JSON.parse(await readFile(join(folder,'release.json'),'utf8'));
  if (manifest.version !== process.env.GITHUB_REF_NAME) throw Error('artifact/tag mismatch');
  await publish(manifest,folder,(path,init)=>fetch(origin.origin+path,{...init,redirect:'error',headers:{authorization:`Bearer ${process.env.JELLIT_PUBLISH_TOKEN}`}}));
}
