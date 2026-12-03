import { Hono } from 'hono';
import { fileKey, isChannels, type Release, type ReleaseFile } from '../releases/contract';

export const releases = new Hono<{Bindings:{RELEASES?: R2Bucket}}>();
const unavailable = () => Response.json({ detail: 'release unavailable' }, { status: 503 });
const absent = () => Response.json({ detail: 'release file not found' }, { status: 404 });

// A storage exception anywhere before the response starts is an outage, not a missing package.
releases.onError(() => unavailable());

releases.use('*', async (c, next) => {
  await next();
  c.res.headers.set('cache-control', 'private, no-store');
});

async function index(bucket: R2Bucket | undefined) {
  const object = await bucket?.get('channels.json');
  if (!object) return null;
  const value: unknown = await object.json();
  return isChannels(value) ? value : null;
}
const matches = (o: R2Object, f: ReleaseFile) => o.size === f.size && o.checksums.toJSON().sha256 === f.sha256;
const directFiles = (release: Release): Release => ({
  ...release,
  files: release.files.filter(file => file.purpose === 'install'),
});

releases.get('/channels', async c => {
  const bucket = c.env.RELEASES;
  const channels = await index(bucket);
  if (!bucket || !channels) return unavailable();
  for (const r of [channels.stable, channels.preview]) {
    if (!r) continue;
    for (const f of directFiles(r).files) {
      const o = await bucket.head(fileKey(r, f));
      if (!o || !matches(o, f)) return unavailable();
    }
  }
  return c.json({
    ...channels,
    stable: channels.stable ? directFiles(channels.stable) : null,
    preview: channels.preview ? directFiles(channels.preview) : null,
  });
});

// Single byte range, including open-ended and suffix forms; clamp an oversized end to EOF.
function parseRange(header: string, size: number) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!m || (!m[1] && !m[2])) return null;
  const offset = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
  const end = m[1] && m[2] ? Math.min(size - 1, Number(m[2])) : size - 1;
  return offset <= end ? { offset, length: end - offset + 1 } : null;
}

releases.get('/files/:version/:name', async c => {
  const bucket = c.env.RELEASES;
  const channels = await index(bucket);
  if (!bucket || !channels) return unavailable();
  const r = [channels.stable, channels.preview].find((s): s is Release => s?.version === c.req.param('version'));
  const f = r?.files.find(a => a.name === c.req.param('name'));
  if (!r || !f) return absent();
  if (f.purpose !== 'install') {
    return c.json({ detail: 'Play-upload asset is not available for direct download' }, 403);
  }
  const key = fileKey(r, f);
  const meta = await bucket.head(key);
  if (!meta) return absent();
  if (!matches(meta, f)) return unavailable();
  const headers = new Headers({ 'accept-ranges': 'bytes', 'etag': meta.httpEtag,
    'content-type': f.purpose === 'install' ? 'application/vnd.android.package-archive' : 'application/octet-stream',
    'content-disposition': `attachment; filename="${f.name}"`, 'x-content-type-options': 'nosniff' });
  const condition = c.req.header('if-none-match')?.split(',').map(s => s.trim().replace(/^W\//, ''));
  if (condition?.some(tag => tag === '*' || tag === meta.httpEtag)) return new Response(null, { status: 304, headers });
  const head = c.req.method === 'HEAD';
  const ifRange = c.req.header('if-range');
  const raw = !head && (!ifRange || ifRange === meta.httpEtag) ? c.req.header('range') : undefined;
  const range = raw !== undefined ? parseRange(raw, f.size) : undefined;
  if (range === null) return new Response(null, { status: 416, headers: { 'content-range': `bytes */${f.size}` } });
  if (range) headers.set('content-range', `bytes ${range.offset}-${range.offset + range.length - 1}/${f.size}`);
  headers.set('content-length', String(range?.length ?? f.size));
  if (head) return new Response(null, { headers });
  const object = await bucket.get(key, { range, onlyIf: { etagMatches: meta.etag } });
  if (!object) return absent();
  if (!('body' in object) || !matches(object, f)) return unavailable();
  return new Response(object.body, { status: range ? 206 : 200, headers });
});
