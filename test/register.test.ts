//! POST /register — the drop_pending_updates guard, the key gate, and the
//! state import.

import { HttpError } from "grammy";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Mock } from "vitest";

import { handleRegister } from "../src/register";
import type { UnpinBot } from "../src/bot";
import { fakeD1 } from "./fake-d1";
import type { FakeD1 } from "./fake-d1";

afterEach(() => vi.useRealTimers());

const ADMIN_KEY = "adm";

interface WebhookOptions {
  drop_pending_updates: boolean;
  secret_token: string;
  allowed_updates: string[];
}

interface CommandMenu {
  commands: { command: string }[];
  scope: string;
  language: string | undefined;
}

interface Registered {
  setWebhook: Mock<(url: string, options: WebhookOptions) => Promise<boolean>>;
  getUnpin: Mock<() => UnpinBot>;
  status: number;
  report: Record<string, unknown>;
  menus: CommandMenu[];
}

function env(db: D1Database, secrets: Partial<Env> = {}): Env {
  return {
    TELOXIDE_TOKEN: "0:t",
    WEBHOOK_SECRET: "hook",
    ADMIN_KEY,
    DB: db,
    ...secrets,
  } as unknown as Env;
}

/** Runs /register against a fake D1 and a bot recording its API calls. */
async function register(
  query = "",
  init: {
    key?: string;
    body?: string;
    fake?: FakeD1;
    secrets?: Partial<Env>;
    setWebhookImpl?: (url: string, options: WebhookOptions) => Promise<boolean>;
  } = {},
): Promise<Registered> {
  const fake = init.fake ?? fakeD1();
  const setWebhook: Mock<(url: string, options: WebhookOptions) => Promise<boolean>> = vi.fn(
    init.setWebhookImpl ?? (async () => true),
  );
  const menus: CommandMenu[] = [];
  const setMyCommands: Mock<
    (
      commands: { command: string }[],
      options: { scope?: { type: string }; language_code?: string },
    ) => Promise<boolean>
  > = vi.fn(async (commands, options) => {
    menus.push({
      commands,
      scope: options.scope?.type ?? "default",
      language: options.language_code,
    });
    return true;
  });
  // Every other Bot API method register touches (default rights, the
  // descriptions) is a no-op — but a real one: a missing method would
  // surface as a failure in the report below.
  const api = new Proxy({ setWebhook, setMyCommands } as Record<string, unknown>, {
    get: (target, key) => (key in target ? target[key as string] : async () => true),
  });
  const unpin = {
    bot: { botInfo: { id: 1, username: "unpinbot" }, api },
    ensureInit: async () => {},
  } as unknown as UnpinBot;
  const getUnpin = vi.fn(() => unpin);

  const response = await handleRegister(
    new Request(`https://bot.example/register${query}`, {
      method: "POST",
      headers: { "X-Register-Key": init.key ?? ADMIN_KEY },
      ...(init.body === undefined ? {} : { body: init.body }),
    }),
    env(fake.db, init.secrets),
    getUnpin,
  );
  const text = await response.text();
  let report: Record<string, unknown> = {};
  // The 403 gate answers plain text, so the parse has to survive it.
  try {
    report = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // left empty; the status is the assertion for a rejected request
  }
  return { setWebhook, getUnpin, status: response.status, report, menus };
}

describe("POST /register", () => {
  it("completes every setup step", async () => {
    const { status, report } = await register();
    expect(report.failures).toEqual([]);
    expect(report.ok).toBe(true);
    expect(status).toBe(200);
  });

  it("keeps the pending-update queue by default", async () => {
    const { setWebhook, report } = await register();
    expect(setWebhook.mock.calls[0]![1].drop_pending_updates).toBe(false);
    expect(report.drop_pending).toBe(false);
  });

  it("drops the queue only on the exact opt-in", async () => {
    // Anything short of ?drop_pending=1 keeps the queue: this flag
    // discards queued auto-forwards, whose posts would stay pinned forever.
    for (const query of ["?drop_pending=1", "?drop_pending=true", "?drop_pending", ""]) {
      const { setWebhook, report } = await register(query);
      expect(setWebhook.mock.calls[0]![1].drop_pending_updates, query).toBe(
        query === "?drop_pending=1",
      );
      expect(report.drop_pending, query).toBe(query === "?drop_pending=1");
    }
  });

  it("points the webhook at its own origin with the secret token", async () => {
    const { setWebhook, report } = await register();
    expect(setWebhook.mock.calls[0]![0]).toBe("https://bot.example/tg");
    expect(setWebhook.mock.calls[0]![1].secret_token).toBe("hook");
    expect(report.webhook).toBe("https://bot.example/tg");
  });

  it("refuses a wrong or missing register key without building a bot", async () => {
    const wrong = await register("", { key: "wrong" });
    expect(wrong.status).toBe(403);
    expect(wrong.getUnpin).not.toHaveBeenCalled();

    const empty = await register("", { key: "" });
    expect(empty.status).toBe(403);
    expect(empty.getUnpin).not.toHaveBeenCalled();
  });

  it("refuses setup while any secret is missing", async () => {
    // Handing Telegram a webhook whose secret_token we never set is worse
    // than failing: every genuine update would 401 and the report would
    // still say ok.
    for (const name of ["TELOXIDE_TOKEN", "WEBHOOK_SECRET", "ADMIN_KEY"] as const) {
      const { status, report, setWebhook, getUnpin } = await register("", {
        secrets: { [name]: undefined },
      });
      // An unset ADMIN_KEY cannot be named without telling an unauthenticated
      // caller how this deployment is configured, so it stops at the gate;
      // the other two are the operator's own setup error.
      expect(status, name).toBe(name === "ADMIN_KEY" ? 403 : 500);
      if (name !== "ADMIN_KEY") {
        expect(report.failures, name).toEqual([
          `${name} is not set; run: wrangler secret put ${name}`,
        ]);
      }
      expect(setWebhook, name).not.toHaveBeenCalled();
      expect(getUnpin, name).not.toHaveBeenCalled();
    }
  });

  it("refuses a webhook secret Telegram would reject", async () => {
    // base64 output carries + / =, and setWebhook answers SECRET_TOKEN_INVALID
    // only after the import and every menu call have already run.
    const { status, report, setWebhook, getUnpin } = await register("", {
      secrets: { WEBHOOK_SECRET: "not/a/valid+secret=" },
    });
    expect(status).toBe(500);
    expect(report.failures).toEqual([
      "WEBHOOK_SECRET must be 1-256 characters of A-Z a-z 0-9 _ -; regenerate it with: openssl rand -hex 16",
    ]);
    expect(setWebhook).not.toHaveBeenCalled();
    expect(getUnpin).not.toHaveBeenCalled();
  });

  it("imports an old state.json verbatim, idempotently", async () => {
    const fake = fakeD1();
    const body = JSON.stringify({ enabled_chats: [-100, 42] });
    const first = await register("", { body, fake });
    expect(first.report.imported).toBe(2);
    expect(fake.rows.has(-100)).toBe(true);
    const second = await register("", { body, fake });
    expect(second.report.imported).toBe(2);
    expect(fake.rows.size).toBe(2);
  });

  it("imports nothing and skips setWebhook when body is not a valid chat-id object", async () => {
    // Reporting "imported 0, ok: true" for the wrong file is the worst
    // answer the operator could get: the migration looks done. And activating
    // setWebhook (especially with ?drop_pending=1) after a storage error
    // would drop updates before any chat is imported.
    for (const [body, reason] of [
      ["null", /JSON object/],
      [JSON.stringify([-1001, -1002]), /JSON object/],
      [JSON.stringify("hello"), /JSON object/],
      [JSON.stringify(123), /JSON object/],
      [JSON.stringify({ enabled_chats: "everything" }), /not a list/],
      [JSON.stringify({ enabled_chats: [1, "2", null, 3.5, 4] }), /not integers/],
      [JSON.stringify({ enabled_chats: [1, 2.0000001] }), /not integers/],
    ] as const) {
      const fake = fakeD1();
      const { status, report, setWebhook, getUnpin } = await register("?drop_pending=1", {
        body,
        fake,
      });
      expect(status, body).toBe(502);
      expect(report.ok, body).toBe(false);
      expect(String(report.storage), body).toMatch(reason);
      expect(fake.rows.size, body).toBe(0);
      expect(setWebhook, body).not.toHaveBeenCalled();
      expect(getUnpin, body).not.toHaveBeenCalled();
    }
  });

  it("ignores a body that carries no enabled_chats at all", async () => {
    const fake = fakeD1();
    const { status, report } = await register("", {
      body: JSON.stringify({ note: "state.json was empty" }),
      fake,
    });
    expect(status).toBe(200);
    expect(report.imported).toBe(0);
  });

  it("refuses an import past the per-invocation ceiling without touching webhook", async () => {
    // One id over the cap. What the number is worth is register.ts's
    // budget arithmetic; this only pins that the ceiling is enforced
    // before anything is written or webhook is configured.
    const fake = fakeD1();
    const { status, report, setWebhook, getUnpin } = await register("?drop_pending=1", {
      body: JSON.stringify({
        enabled_chats: Array.from({ length: 31 }, (_, i) => -i),
      }),
      fake,
    });
    expect(status).toBe(502);
    expect(String(report.storage)).toMatch(/over the 30 limit/);
    expect(fake.rows.size).toBe(0);
    expect(setWebhook).not.toHaveBeenCalled();
    expect(getUnpin).not.toHaveBeenCalled();
  });

  it("retries transient Bot API failures during setup", async () => {
    vi.useFakeTimers();
    let attempts = 0;
    let firstFailed!: () => void;
    const ready = new Promise<void>((resolve) => {
      firstFailed = resolve;
    });
    const pending = register("", {
      setWebhookImpl: async () => {
        attempts += 1;
        if (attempts === 1) {
          firstFailed();
          throw new HttpError("Network request failed", new Error("Network connection lost."));
        }
        return true;
      },
    });
    await ready;
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(500);
    const { status, report, setWebhook } = await pending;
    expect(status).toBe(200);
    expect(report.ok).toBe(true);
    expect(setWebhook).toHaveBeenCalledTimes(2);
  });

  it("registers a menu a private chat can actually see", async () => {
    // A private chat with the bot resolves to the default scope (Bot API:
    // chat → all_private_chats → default), so a bot whose default scope is
    // unset shows an empty menu. Groups and administrators have their own
    // scopes and must keep them.
    const { menus } = await register();
    // One pass per language, three scopes each, in the order the Bot API
    // resolves them: default (private chats), groups, administrators.
    expect(menus.map((m) => `${m.scope}:${m.language ?? "-"}`)).toEqual([
      "default:en",
      "all_group_chats:en",
      "all_chat_administrators:en",
      "default:zh",
      "all_group_chats:zh",
      "all_chat_administrators:zh",
      "default:-",
      "all_group_chats:-",
      "all_chat_administrators:-",
    ]);
    const names = (scope: string) =>
      menus.filter((m) => m.scope === scope).map((m) => m.commands.map((c) => c.command));
    expect(names("default")).toEqual([
      ["start", "help"],
      ["start", "help"],
      ["start", "help"],
    ]);
    expect(names("all_group_chats")).toEqual(names("default"));
    // Only administrators are offered the privileged pair.
    expect(names("all_chat_administrators")).toEqual([
      ["start", "help", "enable", "disable"],
      ["start", "help", "enable", "disable"],
      ["start", "help", "enable", "disable"],
    ]);
  });
});
