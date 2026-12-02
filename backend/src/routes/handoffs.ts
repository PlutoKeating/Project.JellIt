// SayIt → JellIt 行动合同。
// 托付请求带稳定来源 ID、来源修订与幂等键；JellIt 只写自己的行动状态，不接受 issuer 映射。
import { Hono } from 'hono';
import type { AppEnv } from '../app';
import { parseHandoffBody, parseHandoffCancelBody, parseHandoffDeleteBody } from '../services/behavior';

export const handoffs = new Hono<AppEnv>();

handoffs.post('/', async (c) => {
  const input = parseHandoffBody((await c.req.json()) as Record<string, unknown>);
  return c.json(await c.get('hub').handoff(input));
});

handoffs.post('/cancel', async (c) => {
  const input = parseHandoffCancelBody((await c.req.json()) as Record<string, unknown>);
  const out = await c.get('hub').cancelFromSource({
    eventId: input.idempotencyKey,
    source: {
      type: input.sourceProduct,
      id: input.sourceItemId,
      revision: input.sourceRevision,
    },
  });
  if (!out.cancelled) {
    if (out.reason === 'terminal') return c.json({ detail: 'item is terminal', reason: out.reason }, 409);
    return c.json({ detail: 'source item not found', reason: out.reason }, 404);
  }
  const receipt = await c.get('hub').handoffReceipt(input.sourceProduct, input.sourceItemId);
  return c.json({ cancelled: true, receipt });
});

handoffs.post('/delete', async (c) => {
  const input = parseHandoffDeleteBody((await c.req.json()) as Record<string, unknown>);
  return c.json(await c.get('hub').privacyDeleteHandoff(input));
});

handoffs.get('/:sourceProduct/:sourceItemId', async (c) => {
  const receipt = await c.get('hub').handoffReceipt(c.req.param('sourceProduct'), c.req.param('sourceItemId'));
  if (!receipt) return c.json({ detail: 'handoff not found' }, 404);
  return c.json(receipt);
});
