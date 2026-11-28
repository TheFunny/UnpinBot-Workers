# UnpinBot for Cloudflare Workers

A Telegram bot that automatically unpins channel posts auto-forwarded into connected discussion groups, running on [Cloudflare Workers](https://developers.cloudflare.com/workers/) with [grammY](https://grammy.dev) and D1.

Cloudflare Workers port of [TheFunny/UnpinBot](https://github.com/TheFunny/UnpinBot) (Rust, teloxide). A bot token can only use webhook or long polling at a time — never both simultaneously.

- `POST /tg` — Telegram webhook endpoint (verified via `X-Telegram-Bot-Api-Secret-Token`).
- `POST /register` — Idempotent setup endpoint (verified via `X-Register-Key`): creates the D1 table, imports optional state, configures the webhook, menus, descriptions, and default admin rights.
- `GET /health` — Liveness probe (`200 ok` without touching Telegram or D1).

## Requirements

- Node.js 22+ and npm
- A Cloudflare account (the Workers Free plan is sufficient)
- A bot token from [@BotFather](https://t.me/BotFather)

## Configuration

Set secrets via `npx wrangler secret put <NAME>` (or in a gitignored `.dev.vars` file for local dev):

| Name | Description |
| --- | --- |
| `TELOXIDE_TOKEN` | Bot token from @BotFather |
| `WEBHOOK_SECRET` | Webhook secret (`openssl rand -hex 16`; allowed: `A-Z a-z 0-9 _ -`) |
| `ADMIN_KEY` | Key required for `POST /register` |

In `wrangler.jsonc`, set `d1_databases[0].database_id` from `wrangler d1 create`, and prefer a custom domain route over `*.workers.dev` (Telegram may reject wildcard certificates).

## Deployment

1. `npm install`
2. `npx wrangler login`
3. `npx wrangler d1 create unpinbot` and paste the printed `database_id` into `wrangler.jsonc`
4. Set the three secrets (`TELOXIDE_TOKEN`, `WEBHOOK_SECRET`, `ADMIN_KEY`)
5. `npx wrangler deploy`
6. Register the webhook and bot profile (optionally pass the old `pers_data/state.json` to import enabled chats):

   ```bash
   curl -X POST -H "X-Register-Key: $ADMIN_KEY" \
     https://your-host/register --data-binary @pers_data/state.json
   ```

   - Pass `?drop_pending=1` on initial setup to discard queued updates from the old bot (omitted by default so re-runs do not drop pending auto-forwards).
   - `POST /register` imports at most **30** chat IDs per call. For larger `state.json` files, run `/register` without a body first, then import via CLI:

     ```bash
     jq -r '.enabled_chats[] | "INSERT OR IGNORE INTO enabled_chats (chat_id) VALUES (\(.));"' \
       pers_data/state.json > chats.sql
     npx wrangler d1 execute unpinbot --remote --file=chats.sql
     ```

7. Stop the old polling bot. To roll back to polling: `curl "https://api.telegram.org/bot$TELOXIDE_TOKEN/deleteWebhook"`.

## Usage

- `/enable` — Enable auto-unpin in the current group (admin only; bot requires pin-messages permission)
- `/disable` — Disable auto-unpin
- `/start`, `/help` — About and help

Behavior:

- Only Telegram's automatic channel forwards are unpinned; manual forwards stay pinned.
- Group-to-supergroup upgrades migrate the enabled entry automatically.
- Revoking the bot's pin permission or removing it from a group disables auto-unpin and notifies the group when possible.
- UI and command menus follow each user's Telegram language (`en` / `zh`, falling back to `en`).

## Development

| Command | Description |
| --- | --- |
| `npm run dev` | Run locally with `wrangler dev` |
| `npm test` | Run Vitest unit tests |
| `npm run typecheck` | Run `tsc --noEmit` |
| `npm run format` | Format `src` and `test` with Prettier |
| `npm run format:check` | Check formatting |
| `npm run cf-typegen` | Regenerate `worker-configuration.d.ts` from `wrangler.jsonc` |

## CI & Deploy

GitHub Actions CI runs formatting, typecheck, `wrangler types` drift check, tests, and `npm audit` on every push and PR. `.github/workflows/deploy.yml` deploys to Cloudflare after CI passes on `main` when `DEPLOY_ENABLED=1` and the `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` secrets are configured. Keep Cloudflare Workers Builds' Git integration disconnected so deploys stay gated behind CI.

## License

[MIT](LICENSE)
