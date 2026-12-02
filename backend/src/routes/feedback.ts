// 行为流里的用户反馈。反馈评论只留在 JellIt 领域表，不写入 behavior_events。
import { Hono } from 'hono';
import type { AppEnv } from '../app';
import { parseFeedbackBody } from '../services/behavior';

export const feedback = new Hono<AppEnv>();

feedback.post('/', async (c) => {
  const input = parseFeedbackBody((await c.req.json()) as Record<string, unknown>);
  const out = await c.get('hub').recordFeedback(input);
  return c.json({
    feedback_id: out.feedbackId,
    event_id: out.eventId,
    cursor: out.cursor,
    revision: out.revision,
  });
});
