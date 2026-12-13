//! Worker entry: webhook at POST /tg, one-shot setup at POST /register.

import { BotError, webhookCallback } from "grammy";

import { createBot } from "./bot";
import type { UnpinBot } from "./bot";
import { handleRegister } from "./register";
import { keysMatch } from "./secret";
import { transientFailure } from "./unpin";

// One bot per isolate, cached on the token and webhook secret it is built
// from. Bindings can differ across requests (and DB wrappers may be recreated
// per request), so `box.env` is refreshed on every hit while keeping the Bot
// instance and its cached `getMe` identity intact.
interface Boot {
  token: string;
  secret: string;
  box: { env: Env };
  unpin: UnpinBot;
  tg: (request: Request) => Promise<Response>;
}
let boot: Boot | null = null;
function bootFor(env: Env): Boot {
  if (boot === null || boot.token !== env.TELOXIDE_TOKEN || boot.secret !== env.WEBHOOK_SECRET) {
    const box = { env };
    const unpin = createBot(env.TELOXIDE_TOKEN, () => box.env);
    boot = {
      token: env.TELOXIDE_TOKEN,
      secret: env.WEBHOOK_SECRET,
      box,
      unpin,
      tg: webhookCallback(unpin.bot, "cloudflare-mod", {
        secretToken: env.WEBHOOK_SECRET,
        // Stated, not inherited: "throw" is what turns a handler that
        // outran the ceiling into a 5xx, and the 5xx is what hands the
        // update back to Telegram. grammY's default says the same today;
        // "return" would answer 200 and leave the post pinned forever.
        onTimeout: "throw",
        // A ceiling, not a promise that the handler fits inside it: a
        // flood-wait sleep in withRetry overruns it deliberately, and the
        // resulting 5xx is what hands the update back to Telegram (see the
        // note on withRetry).
        timeoutMilliseconds: 30_000,
      }),
    };
  } else {
    boot.box.env = env;
  }
  return boot;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url);

    if (pathname === "/tg" && request.method === "POST") {
      // Trust-boundary check first: wrong senders are rejected before any
      // Telegram round trip (grammY re-verifies the header downstream).
      const given = request.headers.get("X-Telegram-Bot-Api-Secret-Token") ?? "";
      if (!(await keysMatch(given, env.WEBHOOK_SECRET))) {
        if (!env.WEBHOOK_SECRET) {
          // keysMatch fails closed, so a 401 here with no header means the
          // secret was never set — say so instead of leaving an
          // unauthenticated loop that looks like a Telegram problem.
          console.error("WEBHOOK_SECRET is not set; run: wrangler secret put WEBHOOK_SECRET");
        }
        return new Response("Unauthorized", { status: 401 });
      }
      if (!env.TELOXIDE_TOKEN) {
        console.error("TELOXIDE_TOKEN is not set; run: wrangler secret put TELOXIDE_TOKEN");
        return new Response("Bot identity unavailable", { status: 503 });
      }
      // Built here, not above the routing: a 404 or a rejected sender must
      // not cost a Bot instance, and the trust boundary stays first.
      const { unpin, tg } = bootFor(env);
      // getMe must have succeeded before any handler runs (command
      // matching needs botInfo). Failing the request here hands the
      // update back to Telegram, which redelivers it later.
      try {
        await unpin.ensureInit();
      } catch (err) {
        console.error(`getMe failed: ${err}`);
        return new Response("Bot identity unavailable", { status: 503 });
      }
      try {
        return await tg(request);
      } catch (err) {
        const cause = err instanceof BotError ? err.error : err;
        console.error("update handler error:", cause);
        // Transient handler failures (exhausted retries on Telegram or D1)
        // and webhook timeouts return 500 so Telegram redelivers the update;
        // permanent errors return 200 to avoid an endless redelivery loop.
        if (!(err instanceof BotError) || transientFailure(cause)) {
          return new Response("Internal Server Error", { status: 500 });
        }
        return new Response("ok");
      }
    }

    if (pathname === "/register" && request.method === "POST") {
      return handleRegister(request, env, () => bootFor(env).unpin);
    }

    // Liveness only, deliberately: no Telegram round trip and no D1 read,
    // so the answer says the Worker is serving and nothing more — an
    // uptime probe that keeps working when the token or the webhook
    // secret is misconfigured is the whole point.
    if (pathname === "/health" && request.method === "GET") {
      return new Response("ok");
    }

    return new Response("Not Found", { status: 404 });
  },
};
