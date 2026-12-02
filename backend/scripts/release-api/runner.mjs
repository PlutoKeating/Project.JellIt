import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {releasePublishBase} from '../../src/releases/contract.ts';
import {collectGarbage,publish} from '../releases/runner.mjs';

// CI uses only the restricted API route. Never send this token to public
// downloads, to another origin via redirect, or to a caller-supplied path.
export async function publishToAPI(folder, env, request=fetch) {
  const origin=new URL(env.JELLIT_PUBLISH_ORIGIN);
  if (origin.protocol!=='https:' || origin.href!==origin.origin+'/' || !env.JELLIT_PUBLISH_TOKEN) throw Error('expected protected HTTPS API origin and publishing credential');
  const send=(path,init)=>request(origin.origin+releasePublishBase+path,{
    ...init,redirect:'error',headers:{...init.headers,authorization:`Bearer ${env.JELLIT_PUBLISH_TOKEN}`},
  });
  if(folder==='--gc') return collectGarbage(send);
  const release=JSON.parse(await readFile(join(folder,'release.json'),'utf8'));
  if(release.version!==env.GITHUB_REF_NAME) throw Error('artifact/tag mismatch');
  return publish(release,folder,send);
}

if(import.meta.main) await publishToAPI(process.argv[2],process.env);
