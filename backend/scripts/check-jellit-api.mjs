// Run in a clean backend checkout after build:jellit-api. Local, disposable D1 only.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, readdir } from 'node:fs/promises';
import { createTestHarness, unstable_splitSqlQuery } from 'wrangler';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

const configPath = 'wrangler.jellit-api.jsonc';
const config = JSON.parse(await readFile(configPath, 'utf8'));
assert.equal(config.name, 'jellit-api');
assert.equal(config.workers_dev, false);
assert.equal(config.preview_urls, false);
for (const key of ['assets', 'route', 'routes']) assert.equal(config[key], undefined);
for (const binding of [...config.d1_databases, ...config.r2_buckets]) assert.ok(!binding.remote);
assert.equal(config.vars.DELETION_CONSUMER_READY, '0');
assert.ok(!Object.keys(config.vars).some(k => k.startsWith('JNIFY_DATA_')));

const trusted = await generateKeyPair('ES256');
const wrong = await generateKeyPair('ES256');
const keys = [{ ...await exportJWK(trusted.publicKey), kid: 'event', alg: 'ES256' }];
let jwksHits = 0;
const server = createServer((req, res) => {
  if (req.url !== '/security-events/jwks.json') return res.writeHead(404).end();
  jwksHits++;
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ keys }));
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const issuer = `http://127.0.0.1:${server.address().port}`;
const harness = createTestHarness({ workers: [{ configPath, prebuiltWorkerDir: 'dist/jellit-api',
  vars: { CAUSALLY_ISSUER: issuer, ALLOWED_HOSTS: '127.0.0.1' } }] });
try {
  const { url } = await harness.listen();
  assert.equal(url.hostname, '127.0.0.1');
  const { DB } = await harness.getWorker(config.name).getEnv();
  for (const file of (await readdir('migrations')).filter(f => f.endsWith('.sql')).sort()) {
    const statements = unstable_splitSqlQuery(await readFile(`migrations/${file}`, 'utf8'));
    await DB.batch(statements.map(sql => DB.prepare(sql)));
  }
  async function check(path, status, init) {
    const res = await fetch(new URL(path, url), init);
    assert.equal(res.status, status, path);
    assert.match(res.headers.get('content-type'), /application\/json/);
    return await res.json();
  }
  assert.deepEqual(await check('/health', 200), {
    status: 'ok', name: 'jnify-backend', version: config.vars.APP_VERSION, env: 'production',
  });
  assert.deepEqual(await check('/v1/items', 401), { detail: 'unauthorized' });
  assert.deepEqual(await check('/admin/api/meta', 401), { detail: 'unauthorized' });
  assert.deepEqual(await check('/auth/verify', 404), { detail: 'not found' });

  async function event(key) {
    const body = await new SignJWT({ events: {
      'https://schemas.openid.net/secevent/risc/event-type/account-purged': {
        subject: { subject_type: 'iss-sub', iss: issuer, sub: 'candidate-local' },
      },
    } }).setProtectedHeader({ alg: 'ES256', typ: 'secevent+jwt', kid: 'event' })
      .setIssuer(issuer).setAudience('jellit-app').setJti('candidate-event').setIssuedAt().sign(key);
    return { method: 'POST', headers: { 'content-type': 'application/secevent+jwt' }, body };
  }
  const counts = async () => Promise.all(['deleted_subs', 'pending_deletions', 'deletion_receipts']
    .map(table => DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first('n')));
  assert.deepEqual(await counts(), [0, 0, 0]);
  assert.deepEqual(await check('/api/auth/events', 400, await event(wrong.privateKey)), { detail: 'invalid event' });
  assert.ok(jwksHits > 0, 'Worker must reach the loopback JWKS');
  assert.deepEqual(await counts(), [0, 0, 0]);
  // Positive control distinguishes signature rejection from a broken verifier or unbound D1.
  assert.deepEqual(await check('/api/auth/events', 503, await event(trusted.privateKey)), { detail: 'deletion_not_ready' });
  assert.deepEqual(await counts(), [1, 1, 1]);
  console.log('loopback: health 200 JSON, items 401, verify 404 JSON, wrong signature 400 (0/0/0), control 503 (1/1/1)');
} finally {
  server.close();
  await harness.close();
}
