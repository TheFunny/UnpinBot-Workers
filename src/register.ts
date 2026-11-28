//! One-shot setup endpoint (POST /register): state-table DDL, optional
//! state import (the old state.json as the request body), setWebhook, and
//! the bot profile — idempotent, so it can be re-run at any time.

import type { LanguageCode } from "@grammyjs/types";

import { keysMatch } from "./secret";
import { ensureTable, importChats } from "./state";
import { ALL, resolve } from "./i18n";
import type { Lang } from "./i18n";
import type { UnpinBot } from "./bot";
import { withRetry } from "./unpin";

/** Ceiling on one state import. Every imported id costs one D1 query, and
 * a Worker invocation gets 50 subrequests on the Free plan (1000 on
 * Paid) out of which D1 and outbound fetch draw from the same pool — a
 * subrequest is a fetch or a call to D1, per the platform's own limits.
 *
 * So the whole /register call has to fit, not just its import: 18 go to
 * the Bot API (getMe, setWebhook, the default rights, and five calls for
 * each of the three language targets — 17 once the isolate is warm and
 * getMe is cached) and one to the table DDL, which leaves room for 31
 * ids. This ceiling spends 30 of them and keeps one in hand. Anything
 * larger goes in through `wrangler d1 execute --file`, which does not run
 * inside an invocation.
 *
 * ponytail: Cloudflare does not document whether a `db.batch` of N
 * statements spends 1 subrequest or N, and this ceiling is safe either
 * way. Re-derive it from the limits pages before raising it. */
const MAX_IMPORT = 30;

export async function handleRegister(
  request: Request,
  env: Env,
  getUnpin: () => UnpinBot,
): Promise<Response> {
  // The key first, always: an unauthenticated caller learns nothing about
  // this deployment — not even which secrets are set. keysMatch fails
  // closed, so an unset ADMIN_KEY answers 403 exactly like a wrong key,
  // and the log line below is the only place the difference is recorded.
  const key = request.headers.get("X-Register-Key") ?? "";
  if (!(await keysMatch(key, env.ADMIN_KEY))) {
    if (!env.ADMIN_KEY) {
      console.error("ADMIN_KEY is not set; run: wrangler secret put ADMIN_KEY");
    }
    return new Response("Forbidden", { status: 403 });
  }
  // The other two secrets are the remaining input to the setup below, so a
  // missing one is a setup error rather than a wrong key: continuing would
  // hand Telegram a webhook we can never authenticate. ADMIN_KEY is gone
  // from this list — the gate above has already proved it is set.
  const missing: string[] = [];
  for (const name of ["TELOXIDE_TOKEN", "WEBHOOK_SECRET"] as const) {
    if (!env[name]) missing.push(name);
  }
  if (missing.length > 0) {
    return Response.json(
      {
        ok: false,
        failures: missing.map((name) => `${name} is not set; run: wrangler secret put ${name}`),
      },
      { status: 500 },
    );
  }

  // Telegram accepts 1-256 characters of A-Z a-z 0-9 _ - as secret_token and
  // nothing else, so `openssl rand -base64` is a trap: the rejection would
  // otherwise surface only as a setWebhook failure, after every other step
  // had already run. ADMIN_KEY and the token travel nowhere near Telegram's
  // validator, so they are left alone.
  if (!/^[A-Za-z0-9_-]{1,256}$/.test(env.WEBHOOK_SECRET)) {
    return Response.json(
      {
        ok: false,
        failures: [
          "WEBHOOK_SECRET must be 1-256 characters of A-Z a-z 0-9 _ -; regenerate it with: openssl rand -hex 16",
        ],
      },
      { status: 500 },
    );
  }

  const report: Record<string, unknown> = {};
  const failures: string[] = [];
  const step = async (name: string, fn: () => Promise<unknown>): Promise<void> => {
    try {
      await withRetry(fn);
    } catch (err) {
      failures.push(`${name}: ${err}`);
    }
  };

  // Storage first: table plus an optional import — the old state.json can be
  // posted verbatim. The body is untrusted, so nothing reaches D1 unvalidated:
  // chat ids are int64, and a wrong file would bind a string or a float.
  try {
    await ensureTable(env.DB);
    const body = (await request.text()).trim();
    if (body.length > 0) {
      const parsed: unknown = JSON.parse(body);
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("request body must be a JSON object");
      }
      const listed = (parsed as { enabled_chats?: unknown }).enabled_chats;
      // A body without the field is a no-op; one that has it as something
      // other than a list is the wrong file, and importing zero ids while
      // reporting success is the worst answer we could give the operator.
      if (listed !== undefined && !Array.isArray(listed)) {
        throw new Error("enabled_chats is not a list of chat ids");
      }
      const ids: unknown[] = Array.isArray(listed) ? listed : [];
      const chatIds = ids.filter((id): id is number => Number.isSafeInteger(id));
      if (chatIds.length !== ids.length) {
        throw new Error(
          `${ids.length - chatIds.length} of ${ids.length} enabled_chats entries are not integers`,
        );
      }
      if (chatIds.length > MAX_IMPORT) {
        throw new Error(
          `enabled_chats holds ${chatIds.length} ids, over the ${MAX_IMPORT} limit; import via wrangler d1 execute`,
        );
      }
      await importChats(env.DB, chatIds);
      report.imported = chatIds.length;
    }
  } catch (err) {
    report.storage = String(err);
    failures.push(`storage: ${err}`);
    // Abort before setWebhook (and any ?drop_pending=1 queue discard) so a
    // failed table creation or state import never activates a broken webhook.
    return respond(report, failures, null);
  }

  // Build the Bot only after auth, secrets, and storage have succeeded so
  // unauthenticated or misconfigured calls never instantiate a Bot early.
  const unpin = getUnpin();

  // getMe next: every step below needs the same reachable, valid token, so
  // a failure here is reported alone rather than as six identical ones.
  try {
    await unpin.ensureInit();
    report.bot = `@${unpin.bot.botInfo?.username ?? "?"}`;
  } catch (err) {
    failures.push(`getMe: ${err}`);
    return respond(report, failures, null);
  }

  const url = new URL(request.url);
  const webhookUrl = `${url.origin}/tg`;
  // Dropping the queue is destructive and belongs to the first setup —
  // a stale update discarded now is an auto-forward that stays pinned
  // forever, and the documented way to re-run /register after a config
  // change would hit it. Opt in explicitly with ?drop_pending=1.
  const dropPending = url.searchParams.get("drop_pending") === "1";
  report.drop_pending = dropPending;
  await step("setWebhook", () =>
    unpin.bot.api.setWebhook(webhookUrl, {
      secret_token: env.WEBHOOK_SECRET,
      // Two update types is the whole contract, not a preference: the
      // handlers assume them. Widening this list is what would put channel
      // posts (which carry no `ctx.message`) in front of them.
      allowed_updates: ["message", "my_chat_member"],
      drop_pending_updates: dropPending,
    }),
  );
  await step("default_admin_rights", () =>
    unpin.bot.api.setMyDefaultAdministratorRights({
      rights: {
        is_anonymous: false,
        can_manage_chat: false,
        can_delete_messages: false,
        can_manage_video_chats: false,
        can_restrict_members: false,
        can_promote_members: false,
        can_change_info: false,
        can_invite_users: false,
        can_pin_messages: true,
        can_manage_topics: false,
        can_post_stories: false,
        can_edit_stories: false,
        // Required by the current Bot API type; false keeps the Rust
        // release's intent of granting nothing but can_pin_messages.
        can_delete_stories: false,
        can_send_welcome_messages: false,
        // can_post_messages / can_edit_messages: channel-only rights,
        // omitted exactly like the Rust release's default profile.
      },
    }),
  );

  // Command menus, description, and short description — once per embedded
  // language plus the no-language default, as setup_bot_profile did.
  const targets: ReadonlyArray<readonly [LanguageCode | undefined, Lang]> = [
    ...ALL.map(([code, lang]) => [code as LanguageCode, lang] as const),
    [undefined, resolve(undefined)],
  ];
  for (const [code, lang] of targets) {
    const basic = [
      { command: "start", description: lang.cmd.start },
      { command: "help", description: lang.cmd.help },
    ];
    const admin = [
      ...basic,
      { command: "enable", description: lang.cmd.enable },
      { command: "disable", description: lang.cmd.disable },
    ];
    const label = code ?? "default";
    // The default scope must be set: a private chat resolves to it (Bot API
    // order: chat → all_private_chats → default) and shows an empty menu
    // without it. Basic commands only: enable and disable are refused
    // outside a group and to non-admins, so listing them would advertise
    // commands the bot answers with a refusal.
    await step(`setMyCommands(default,${label})`, () =>
      unpin.bot.api.setMyCommands(basic, {
        scope: { type: "default" },
        language_code: code,
      }),
    );
    await step(`setMyCommands(groups,${label})`, () =>
      unpin.bot.api.setMyCommands(basic, {
        scope: { type: "all_group_chats" },
        language_code: code,
      }),
    );
    await step(`setMyCommands(admins,${label})`, () =>
      unpin.bot.api.setMyCommands(admin, {
        scope: { type: "all_chat_administrators" },
        language_code: code,
      }),
    );
    await step(`setMyDescription(${label})`, () =>
      unpin.bot.api.setMyDescription(lang.description, {
        language_code: code,
      }),
    );
    // The catalogs carry no short string, so the long description goes out
    // as the short one too — both stay within setMyShortDescription's
    // 120-character limit (setMyDescription allows 512). A dedicated
    // `short_description` key is the fix if either catalog ever outgrows 120.
    await step(`setMyShortDescription(${label})`, () =>
      unpin.bot.api.setMyShortDescription(lang.description, {
        language_code: code,
      }),
    );
  }

  report.webhook = webhookUrl;
  return respond(report, failures, webhookUrl);
}

function respond(
  report: Record<string, unknown>,
  failures: string[],
  webhookUrl: string | null,
): Response {
  const ok = failures.length === 0;
  return Response.json(
    { ok, webhook: webhookUrl, failures, ...report },
    { status: ok ? 200 : 502 },
  );
}
