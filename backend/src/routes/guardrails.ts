import { Hono } from 'hono';
import type { AppEnv } from '../app';
import type { GuardrailValues } from '../store/user-store';

export const guardrails = new Hono<AppEnv>();

function toOut(g: GuardrailValues) {
  return {
    quiet_hours_start: g.quiet_hours_start,
    quiet_hours_end: g.quiet_hours_end,
    max_nudge_budget: g.max_nudge_budget,
    privacy_scope: g.privacy_scope,
  };
}

guardrails.get('/', async (c) => c.json(toOut(await c.get('hub').readGuardrails())));

guardrails.put('/', async (c) => {
  const body = await c.req.json<{
    quiet_hours_start?: string;
    quiet_hours_end?: string;
    max_nudge_budget?: number;
    privacy_scope?: Record<string, boolean>;
  }>();
  const patch: Partial<GuardrailValues> = {};
  if (body.quiet_hours_start !== undefined) patch.quiet_hours_start = body.quiet_hours_start;
  if (body.quiet_hours_end !== undefined) patch.quiet_hours_end = body.quiet_hours_end;
  if (body.max_nudge_budget !== undefined) patch.max_nudge_budget = body.max_nudge_budget;
  if (body.privacy_scope !== undefined) patch.privacy_scope = body.privacy_scope;
  return c.json(toOut(await c.get('hub').writeGuardrails(patch)));
});
