// Separate from the public reader; its only data binding is the private distribution bucket.
import { isChannels, fileKey, type Channels, type Release, type ReleaseFile } from '../../src/releases/contract';
import { timingSafeEqual } from 'node:crypto';

type Env = { RELEASES: R2Bucket; PUBLISH_TOKEN: string; WITHDRAW_TOKEN?: string };
type Receipt = { release: Release; base: string | null; generation: number };
const conflict = () => new Response('stale generation, version conflict, or incomplete upload', {status:409});
const absent = new Headers({'If-None-Match':'*'});
const key = (version: string) => `publisher/${version}.json`;
const snapshot = async (b: R2Bucket) => {
  const obj = await b.get('channels.json');
  const index = obj ? await obj.json<Channels>() : null;
  if (obj && !isChannels(index)) throw Error('invalid channels.json');
  return {index, etag:obj?.etag ?? null};
};
const match = (obj: R2Object | null, f: ReleaseFile) => obj?.size === f.size && obj.checksums.toJSON().sha256 === f.sha256;
async function intact(b: R2Bucket, release: Release | null) {
  if (release) for (const f of release.files) if (!match(await b.head(fileKey(release,f)),f)) return false;
  return true;
}
const same = (a: unknown,b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const valid = (r: Release) => isChannels({schemaVersion:1,product:'jellit',generation:1,preview:r,stable:null}) && r?.files.length === 2;

// A version's immutable receipt prevents its path from becoming live again after
// its base generation is gone. GC never creates receipts or changes channels.
async function sweep(b:R2Bucket, index:Channels, etag:string) {
  if (!await intact(b,index.stable) || !await intact(b,index.preview)) return conflict();
  const current = async () => (await b.head('channels.json'))?.etag === etag;
  let cursor: string | undefined;
  do {
    const page = await b.list({prefix:'files/',cursor});
    for (const {key:objectKey} of page.objects) {
      const m = /^files\/(v\d+\.\d+\.\d+)\/(app-release\.(?:apk|aab))$/.exec(objectKey);
      if (!m) return conflict();
      if ([index.preview?.version,index.stable?.version].includes(m[1])) continue;
      const old = await (await b.get(key(m[1])))?.json<Receipt>();
      if (!old || !valid(old.release) || old.release.version !== m[1] || !Number.isSafeInteger(old.generation) || old.generation < 0 ||
          (old.generation === 0 ? old.base !== null : !old.base || typeof old.base !== 'string')) return conflict();
      if (old.generation >= index.generation) continue;
      const f = old.release.files.find(f=>f.name === m[2]);
      const obj = await b.head(objectKey);
      if (!obj) continue; // Another collector may have completed this deletion.
      if (!f || !match(obj,f) || !await current()) return conflict();
      await b.delete(objectKey);
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return await current() ? Response.json({cleaned:index.generation}) : conflict();
}

async function handle(req: Request, b: R2Bucket) {
  const path = new URL(req.url).pathname;
  const {index,etag} = await snapshot(b);
  const generation = index?.generation ?? 0;
  if (path === '/state' && req.method === 'GET') return Response.json({generation,etag:etag ? `"${etag}"` : null});
  if (path === '/gc' && req.method === 'POST') {
    const {generation:expected} = await req.json<{generation:number}>();
    if (!index || !etag || expected !== generation || req.headers.get('if-match') !== `"${etag}"`) return new Response(null,{status:412});
    return sweep(b,index,etag);
  }
  if (path === '/withdraw' && req.method === 'POST') {
    const input = await req.json<{generation:number;version:string}>();
    const expected = req.headers.get('if-match');
    if (!index || !expected || expected !== `"${etag}"` || input.generation !== generation) return new Response(null,{status:412});
    const slot = index.preview?.version === input.version ? 'preview' : 'stable';
    const release = index[slot];
    if (release?.version !== input.version || !release?.files.length) return conflict();
    // Keep the sequence watermark; a re-run must not refill the emptied slot.
    const next = {...index,generation:generation+1,[slot]:{...release,files:[]}};
    const written = await b.put('channels.json',JSON.stringify(next),{onlyIf:{etagMatches:etag!}});
    return written ? Response.json({withdrawn:input.version,generation:next.generation}) : new Response(null,{status:412});
  }
  if (path === '/begin' && req.method === 'POST') {
    const release = await req.json<Release>();
    if (!valid(release)) return new Response('invalid release',{status:400});
    const record = {release,base:etag,generation};
    const existing = await (await b.get(key(release.version)))?.json<Receipt>();
    if (existing && !same(existing.release,release)) return conflict();
    if (existing && existing.generation+1 === generation && same(index?.preview,release)) return Response.json({committed:generation});
    if ((index && (!index.preview || release.sequence <= index.preview.sequence || release.version === index.stable?.version)) ||
        (existing && (existing.base !== etag || existing.generation !== generation))) return conflict();
    if (!existing && !await b.put(key(release.version),JSON.stringify(record),{onlyIf:absent})) return conflict();
    return Response.json({committed:null});
  }
  const route = /^\/(v\d+\.\d+\.\d+)\/(app-release\.(?:apk|aab)|commit|clean\/(\d+))$/.exec(path);
  if (!route) return new Response(null,{status:404});
  const [,version,op,target] = route;
  const receipt = await (await b.get(key(version)))?.json<Receipt>();
  if (!receipt || !valid(receipt.release) || receipt.release.version !== version) return conflict();
  const {release} = receipt;
  if (target && req.method === 'POST') {
    if (!index || !etag || !same(index.preview,release) || generation !== receipt.generation+1 || generation !== Number(target)) return conflict();
    return sweep(b,index,etag);
  }
  if (receipt.base !== etag || receipt.generation !== generation) return conflict();
  const file = release.files.find(f=>f.name === op);
  if (file && req.method === 'PUT') {
    const k = fileKey(release,file);
    if (!await b.head(k)) {
      if (Number(req.headers.get('content-length')) !== file.size || !req.body) return conflict();
      await b.put(k,req.body,{sha256:file.sha256,onlyIf:absent});
      // A slow PUT can finish after a competing generation has already swept files/.
      // Only reclaim our own permanently fenced path; never touch either live version.
      const now = await snapshot(b);
      if (now.etag !== etag) {
        if (now.index && now.index.generation > generation &&
            ![now.index.stable?.version,now.index.preview?.version].includes(version) &&
            (await b.head('channels.json'))?.etag === now.etag) await b.delete(k);
        return conflict();
      }
    }
    return match(await b.head(k),file) ? Response.json({verified:file.sha256}) : conflict();
  }
  if (op === 'commit' && req.method === 'POST') {
    if (!await intact(b,index?.preview ?? null) || !await intact(b,release)) return conflict();
    const next = {schemaVersion:1,product:'jellit',generation:generation+1,stable:index?.preview ?? null,preview:release};
    if (!isChannels(next)) return conflict();
    const written = await b.put('channels.json',JSON.stringify(next),{onlyIf:etag ? {etagMatches:etag} : absent});
    return written ? Response.json({committed:next.generation}) : conflict();
  }
  return new Response(null,{status:405});
}

export default {async fetch(req:Request,env:Env) {
  // A shared value would let the CI publisher exercise maintainer-only
  // withdrawal authority. Reject every writer route until the credentials
  // are separated rather than silently collapsing the privilege boundary.
  if (!env.PUBLISH_TOKEN || (env.WITHDRAW_TOKEN && env.WITHDRAW_TOKEN === env.PUBLISH_TOKEN)) {
    return new Response(null,{status:403});
  }
  const enc = new TextEncoder();
  const header = req.headers.get('authorization') ?? '';
  const actual = enc.encode(header);
  const path = new URL(req.url).pathname;
  const tokens = path === '/withdraw' ? [env.WITHDRAW_TOKEN] : path === '/state' ? [env.WITHDRAW_TOKEN,env.PUBLISH_TOKEN] : [env.PUBLISH_TOKEN];
  if (!tokens.some(token => {
    const expected = enc.encode(`Bearer ${token}`);
    return token && actual.length === expected.length && timingSafeEqual(actual,expected);
  })) return new Response(null,{status:403});
  return handle(req,env.RELEASES);
}};
