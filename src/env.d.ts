// Secrets come from `wrangler secret put` (or .dev.vars locally);
// worker-configuration.d.ts only includes them when .dev.vars exists
// during `wrangler types`, so this global interface merges with `Env` to
// keep them typed on a clean checkout.

interface Env {
  /** Bot token from @BotFather. */
  TELOXIDE_TOKEN: string;
  /** `secret_token` handed to setWebhook; validated by grammY as the
   * X-Telegram-Bot-Api-Secret-Token header on every webhook request. */
  WEBHOOK_SECRET: string;
  /** Key required by POST /register (X-Register-Key header). */
  ADMIN_KEY: string;
}
