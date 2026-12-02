import type { Env } from '../config';
import type { UserData } from '../store/user-data';
import type { Item, NudgeOrigin } from '../store/user-store';

async function sourceAllows(env: Env, sub: string, origin: Extract<NudgeOrigin, {kind: 'sayit'}>) {
  if (!env.SAYIT_ACTION_VERIFY || !sub) return false;
  const request = { schema_version: 'sayit.action.verify.v1', sub, source_item_id: origin.id, source_revision: origin.revision };
  try {
    const response = await env.SAYIT_ACTION_VERIFY.fetch('https://sayit.internal/v1/action/verify', {
      method: 'POST', headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
      body: JSON.stringify(request), redirect: 'error', signal: AbortSignal.timeout(3000),
    });
    if (response.status !== 200) return false;
    const r = await response.json<Partial<typeof request> & { authorized?: boolean; actionable?: boolean }>();
    return r?.schema_version === request.schema_version && r.sub === sub && r.source_item_id === origin.id &&
      r.source_revision === origin.revision && r.authorized === true && r.actionable === true;
  } catch { return false; } // unavailable, timeout, malformed reply: no notification or cached permit
}

export async function tryWindow(hub: UserData, env: Env, sub: string, item: Pick<Item, 'id' | 'updated_at'>,
  reasonCode: string, local: boolean, deferred = false) {
  const origin = await hub.getNudgeOrigin(item.id);
  const native = origin.kind === 'native';
  const expires = Date.now() + 4000;
  if (deferred || origin.kind === 'blocked' || (origin.kind === 'sayit' && !await sourceAllows(env, sub, origin))) {
    return { native, delivery: null };
  }
  const delivery = await hub.claimWindow({ itemId: item.id, updatedAt: item.updated_at, origin, reasonCode, local, expires });
  return { native, delivery };
}
