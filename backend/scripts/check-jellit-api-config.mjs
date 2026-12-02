// First build step: inspect the checked-in candidate, before Wrangler bundles it.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

export const configPath = 'wrangler.jellit-api.jsonc';
export const config = JSON.parse(await readFile(configPath, 'utf8'));
assert.equal(config.name, 'jellit-api');
assert.equal(config.workers_dev, false);
assert.equal(config.preview_urls, false);
assert.deepEqual(config.triggers?.crons, [], 'candidate requires explicit triggers.crons = []');
for (const key of ['assets', 'route', 'routes', 'env']) {
  assert.ok(!(key in config), `candidate must not set ${key}`);
}
for (const binding of [...config.d1_databases, ...config.r2_buckets]) assert.ok(!binding.remote);
assert.equal(config.vars.DELETION_CONSUMER_READY, '0');
assert.ok(!('SESSION_SECRET' in config.vars), 'session signing keys must never be bundled');
assert.ok(!Object.keys(config.vars).some(k => k.startsWith('JNIFY_DATA_')));
