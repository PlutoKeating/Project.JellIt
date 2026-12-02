// 行为结果流：只读快照、append-only 事件、权威投递回执与删除回执。
// 读取不产生副作用；投递回执只证明触达事实，不写决定、不把事项标为完成。
import { Hono } from 'hono';
import type { AppEnv } from '../app';
import { parseDeliveryBody, parseEventQuery, parseReceiptParam } from '../services/behavior';

export const behavior = new Hono<AppEnv>();

behavior.get('/snapshot', async (c) => {
  return c.json(await c.get('hub').behaviorSnapshot());
});

behavior.get('/events', async (c) => {
  const query = parseEventQuery({ after: c.req.query('after'), limit: c.req.query('limit') });
  return c.json(await c.get('hub').listBehaviorEvents(query));
});

behavior.post('/delivery', async (c) => {
  const input = parseDeliveryBody((await c.req.json()) as Record<string, unknown>);
  const out = await c.get('hub').recordDelivery(input);
  return c.json({
    event_id: out.eventId,
    cursor: out.cursor,
    revision: out.revision,
    nudge_id: input.nudgeId,
    status: out.status,
    authority: 'delivery_receipt',
    // 权威投递回执不是完成证据；打开/送达都不能被消费方当成 done。
    completion: false,
  });
});

behavior.get('/deletion/:receipt', async (c) => {
  const receipt = parseReceiptParam(c.req.param('receipt'));
  const found = await c.get('hub').readDeletionReceipt(receipt);
  if (!found) return c.json({ detail: 'receipt not found' }, 404);
  return c.json(found);
});
