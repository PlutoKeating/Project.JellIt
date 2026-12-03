// Run from backend/. Render only; no credentials, Wrangler or network required.
import { writeFile } from 'node:fs/promises';
import { config } from './check-jellit-api-config.mjs';

const [stage, ...extra] = process.argv.slice(2);
if (!['release', 'api', 'consumer', 'ready'].includes(stage) || extra.length) {
  throw new Error('Expected one stage: release | api | consumer | ready');
}

const paths = ['/api/releases/*', '/api/internal/releases/*', '/health'];
if (stage !== 'release') {
  paths.push('/v1/*', '/api/auth/events');
  config.services = [{ binding: 'SAYIT_ACTION_VERIFY', service: 'sayit-api', entrypoint: 'SayItActionVerify' }];
}
config.routes = paths.map(path => ({ pattern: `https://jellit.plutokeating.beer${path}`, zone_name: 'plutokeating.beer' }));
if (stage === 'consumer' || stage === 'ready') config.triggers.crons = ['*/15 * * * *'];
if (stage === 'ready') config.vars.DELETION_CONSUMER_READY = '1';

// Keep the config beside the candidate: main, migrations_dir and $schema are relative.
const file = `wrangler.jellit-rollout.${stage}.json`;
await writeFile(file, JSON.stringify(config, null, 2) + '\n');
console.log(file);
