import { makeApp } from './app';
import type { Env } from './config';
import { consumePendingDeletions } from './services/deletion-consumer';

export { UserHub } from './do/user-hub';

const app = makeApp(process.env as unknown as Env);

/**
 * Cron 入口：消费 pending_deletions。与 DELETION_CONSUMER_READY 解耦——
 * 该 flag 只控制 RISC 回 202 还是 503；消费者可以先行运行，验证后再把 flag 翻到 1。
 */
export async function scheduled(_controller: ScheduledController, env: Env): Promise<void> {
  if (!env.DB || !env.USER_HUB || !env.JELLIT_OBJECTS) {
    console.warn('[jellit] deletion consumer skipped: bindings not ready');
    return;
  }
  try {
    const out = await consumePendingDeletions(env);
    if (out.failed > 0) console.warn(`[jellit] deletion consumer failures: ${out.failed}`);
  } catch (err) {
    console.error('[jellit] deletion consumer failed', err instanceof Error ? err.message : String(err));
  }
}

export default {
  fetch: (request: Request, env: Env, ctx: ExecutionContext) => app.fetch(request, env, ctx),
  scheduled,
};
