import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import fixture from '../fixtures/release-channels.json' with { type: 'json' };

// Existing entry point, no Wrangler config, disk persistence, D1 or business R2.
export async function releaseRuntime() {
  const bundle = await build({ entryPoints: ['src/index.ts'], bundle: true, write: false,
    platform: 'browser', external: ['cloudflare:*', 'node:*'], format: 'esm' });
  const outbound = [];
  const mf = new Miniflare(convertV4MiniflareOptions({ modules: true, script: bundle.outputFiles[0].text,
    compatibilityDate: '2026-08-01', compatibilityFlags: ['nodejs_compat'],
    r2Buckets: ['RELEASES'], outboundService(req) { outbound.push(req.url); return new Response(null, { status: 403 }); } }));
  const bucket = await mf.getR2Bucket('RELEASES');
  async function seed() {
    for (const r of [fixture.stable, fixture.preview]) for (const f of r.files) {
      await bucket.put(`files/${r.version}/${f.name}`, `${r.version}:${f.name.slice(-3)}`, { sha256: f.sha256 });
    }
    await bucket.put('channels.json', JSON.stringify(fixture));
  }
  return { mf, bucket, outbound, seed };
}
