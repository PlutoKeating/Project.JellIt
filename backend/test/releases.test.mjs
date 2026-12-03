import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { releaseRuntime } from './helpers/release-runtime.mjs';
import { createHash } from 'node:crypto';
import fixture from './fixtures/release-channels.json';
import { makeApp } from '../src/app';

describe('release storage faults before headers are sent', () => {
  const path = 'files/v0.2.0/app-release.apk';
  it.each([
    ['channels', 'index-get'], [path, 'index-get'], ['channels', 'index-json'],
    ['channels', 'head'], [path, 'head'], [path, 'file-get'], [path, 'stream-open'],
  ])('%s: %s fails unavailable, without exposing details or another download', async (route, fault) => {
    function fail() { throw new Error('private R2 fault details'); }
    const meta = { size: 10, etag: 'test', httpEtag: '"test"', checksums: { toJSON: () => ({ sha256: fixture.stable.files[0].sha256 }) } };
    const env = { RELEASES: {
      async get(key) {
        if (key === 'channels.json') return fault === 'index-get' ? fail() : {
          async json() { return fault === 'index-json' ? fail() : structuredClone(fixture); },
        };
        if (fault === 'file-get') fail();
        return { ...meta, get body() { return fail(); } };
      },
      async head() { return fault === 'head' ? fail() : meta; },
    } };
    const res = await makeApp(env).request(`http://localhost/api/releases/${route}`, {}, env);
    expect(res.status).toBe(503);
    expect(res.headers.get('cache-control')).toContain('no-store');
    expect(await res.json()).toEqual({ detail: 'release unavailable' });
  });
});

describe('official downloads (existing Worker, ephemeral RELEASES only)', () => {
  let mf, bucket, outbound, seed;
  const request = (path, init) => mf.dispatchFetch(`http://localhost/api/releases/${path}`, init);
  const save = index => bucket.put('channels.json', JSON.stringify(index));
  const path = 'files/v0.2.0/app-release.apk';
  beforeAll(async () => {
    ({ mf, bucket, outbound, seed } = await releaseRuntime());
  });
  beforeEach(() => seed());
  afterAll(async () => { await mf?.dispose(); expect(outbound).toEqual([]); });

  it('projects the current v0.2/v0.3 index to installable APKs and streams each exact APK', async () => {
    expect(fixture.stable.files.map(f => f.purpose)).toEqual(['install', 'store']);
    expect(fixture.preview.files.map(f => f.purpose)).toEqual(['install', 'store']);
    const publicIndex = await (await request('channels')).json();
    expect([publicIndex.stable.version, publicIndex.preview.version]).toEqual(['v0.2.0', 'v0.3.0']);
    expect(publicIndex.stable.files).toEqual([fixture.stable.files[0]]);
    expect(publicIndex.preview.files).toEqual([fixture.preview.files[0]]);
    for (const r of [fixture.stable, fixture.preview]) for (const f of r.files.filter(f => f.purpose === 'install')) {
      const res = await request(`files/${r.version}/${f.name}`);
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toContain('no-store');
      expect(createHash('sha256').update(await res.bytes()).digest('hex')).toBe(f.sha256);
    }
    const head = await request(path, { method: 'HEAD' });
    expect([head.status, head.headers.get('content-length'), await head.text()]).toEqual([200, '10', '']);
    const part = await request(path, { headers: { range: 'bytes=1-3' } });
    expect([part.status, part.headers.get('content-range'), await part.text()]).toEqual([206, 'bytes 1-3/10', '0.2']);
    expect((await request(path, { headers: { 'if-none-match': head.headers.get('etag') } })).status).toBe(304);
    expect(await (await request(path, { headers: { range: 'bytes=-3' } })).text()).toBe('apk');
    expect((await request(path, { headers: { range: 'bytes=10-' } })).status).toBe(416);
  });

  it('keeps Play-upload AAB bytes private and returns an explicit non-install response', async () => {
    for (const r of [fixture.stable, fixture.preview]) {
      const aab = r.files.find(f => f.purpose === 'store');
      const route = `files/${r.version}/${aab.name}`;
      const response = await request(route);
      expect(response.status).toBe(403);
      expect(response.headers.get('cache-control')).toContain('no-store');
      expect(await response.json()).toEqual({ detail: 'Play-upload asset is not available for direct download' });
      expect((await request(route, { headers: { range: 'bytes=0-1' } })).status).toBe(403);
      expect(await bucket.head(route)).not.toBeNull();
    }
  });

  it('does not let an archived AAB outage block the public APK index', async () => {
    await bucket.delete('files/v0.2.0/app-release.aab');
    const response = await request('channels');
    expect(response.status).toBe(200);
    expect((await response.json()).stable.files).toEqual([fixture.stable.files[0]]);
  });

  it('gates even HEAD, conditional and ranged requests after rotation, while old bytes still exist', async () => {
    const current = await request(path);
    expect(current.status).toBe(200);
    const body = 'v0.4.0:apk';
    const sha256 = createHash('sha256').update(body).digest('hex');
    const third = { ...fixture.preview, sequence: 7, version: 'v0.4.0', files: [{ ...fixture.preview.files[0], sha256 }] };
    const thirdPath = 'files/v0.4.0/app-release.apk';
    await bucket.put(thirdPath, body, { sha256 });
    expect((await request(thirdPath)).status).toBe(404);
    await save({ ...fixture, generation: 3, stable: fixture.preview, preview: third });
    expect(await (await request(thirdPath)).text()).toBe(body);
    expect(await bucket.head(path)).not.toBeNull();
    for (const init of [{}, { method: 'HEAD' }, { headers: { range: 'bytes=0-1' } },
      { headers: { 'if-none-match': current.headers.get('etag') } }]) {
      const res = await request(path, init);
      expect(res.status).toBe(404);
      expect(res.headers.get('cache-control')).toContain('no-store');
    }
  });

  it('fails closed with no channels.json; exposes no write endpoint', async () => {
    expect((await request('channels', { method: 'PUT', body: '{}' })).ok).toBe(false);
    const listed = await (await request('channels')).json();
    expect(listed.stable.files).toEqual([fixture.stable.files[0]]);
    expect(listed.preview.files).toEqual([fixture.preview.files[0]]);
    await bucket.delete('channels.json');
    for (const p of ['channels', path]) {
      const res = await request(p);
      expect(res.status).toBe(503);
      expect(res.headers.get('cache-control')).toContain('no-store');
    }
  });

  it('rejects unlisted and missing files, never substitutes a different version', async () => {
    await save({ ...fixture, stable: { ...fixture.stable, files: fixture.stable.files.slice(1) } });
    expect((await request(path)).status).toBe(404);
    expect((await (await request('channels')).json()).stable.files).toEqual([]);
    await save(fixture);
    await bucket.delete(path);
    expect((await request(path)).status).toBe(404);
    const manifest = await request('channels');
    expect(manifest.status).toBe(503);
    expect(manifest.headers.get('cache-control')).toContain('no-store');
    expect(await manifest.json()).toEqual({ detail: 'release unavailable' });
  });

  it('fails closed on digest mismatch (including partial reads) or malformed index', async () => {
    const bytes = 'wrong!data';
    await bucket.put(path, bytes, { sha256: createHash('sha256').update(bytes).digest('hex') });
    expect((await request(path)).status).toBe(503);
    const manifest = await request('channels');
    expect(manifest.status).toBe(503);
    expect(manifest.headers.get('cache-control')).toContain('no-store');
    expect(await manifest.json()).toEqual({ detail: 'release unavailable' });
    expect((await request(path, { headers: { range: 'bytes=0-1' } })).status).toBe(503);
    await save({ ...fixture, preview: { ...fixture.preview, files: [{ ...fixture.preview.files[1], purpose: 'install' }] } });
    expect((await request('files/v0.3.0/app-release.aab')).status).toBe(503);
  });
});
