export interface Env {
  /** Private, verify-only SayIt entrypoint. Never fall back to a public URL. */
  SAYIT_ACTION_VERIFY?: Pick<Fetcher, 'fetch'>;
  /**
   * LEGACY：旧 Node 数据服务（data/）的地址，只用于退役前的一次性配置回填
   * （/admin/api/config/backfill 读 system_config）。请求路径不再使用；回填后删除。
   */
  JNIFY_DATA_URL?: string;
  /** LEGACY：旧数据服务的服务密钥，与 JNIFY_DATA_URL 一起只服务回填；回填后删除。 */
  JNIFY_DATA_KEY?: string;
  /** CausallyID（三产品统一账号服务）的 OIDC issuer，例如 https://id.causally.xyz */
  CAUSALLY_ISSUER?: string;
  /** 在 CausallyID 登记了 JellIt 的客户端 ID，逗号分隔（jellit-app,jellit-web） */
  CAUSALLY_CLIENT_IDS?: string;
  /** 每用户 Durable Object（idFromName(sub)）；生产必须绑定，缺失时 /v1 失败关闭 503。 */
  USER_HUB?: DurableObjectNamespace;
  /** D1：跨用户索引、删除墓碑与待执行删除任务；生产必须绑定。 */
  DB?: D1Database;
  /** R2：附件与导出对象；私有桶，对象键 u/<sha256(sub)>/<kind>/<contentId>，无公开 URL。 */
  JELLIT_OBJECTS?: R2Bucket;
  /** Private official-release bucket. Never fall back to business objects. */
  RELEASES?: R2Bucket;
  PUBLISH_TOKEN?: string;
  WITHDRAW_TOKEN?: string;
  APP_ENV?: string;
  /** 逗号分隔的 Host 白名单；jellit 是切流目标，切流前当前线上是 jnify，过渡期两者都放行。 */
  ALLOWED_HOSTS?: string;
  /** Task 8 删除消费者就绪后才设为 "1"；在此之前删除事件持久化但回 503。 */
  DELETION_CONSUMER_READY?: string;
  APP_VERSION?: string;
  CORS_ORIGINS?: string;
  LOG_LEVEL?: string;
  RATE_LIMIT_PER_MINUTE?: string;
  QUIET_HOURS_START?: string;
  QUIET_HOURS_END?: string;
  MAX_NUDGE_BUDGET?: string;
  LLM_API_BASE?: string;
  LLM_API_KEY?: string;
  LLM_MODEL?: string;
  SESSION_SECRET?: string;
  ADMIN_USERNAME?: string;
  ADMIN_PASSWORD?: string;
  GH_PAT?: string;
  SMTP_HOST?: string;
  SMTP_PORT?: string;
  SMTP_USER?: string;
  SMTP_AUTH?: string;
  TIANDITU_KEY?: string;
  DEBUG?: string;
}

export const DEFAULTS = {
  APP_ENV: 'development',
  APP_VERSION: '0.1.0',
  ALLOWED_HOSTS: 'jnify.plutokeating.beer,jellit.plutokeating.beer',
  DELETION_CONSUMER_READY: '0',
  CORS_ORIGINS: 'https://jnify.plutokeating.beer,https://jellit.plutokeating.beer',
  LOG_LEVEL: 'info',
  RATE_LIMIT_PER_MINUTE: 60,
  QUIET_HOURS_START: '23:30',
  QUIET_HOURS_END: '08:30',
  MAX_NUDGE_BUDGET: 3,
} as const;

export function num(env: Partial<Env>, key: 'RATE_LIMIT_PER_MINUTE' | 'MAX_NUDGE_BUDGET'): number {
  const raw = env[key];
  const n = raw === undefined ? NaN : Number(raw);
  return Number.isFinite(n) ? n : DEFAULTS[key];
}
