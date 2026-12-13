import { GrammyError } from "grammy";
import { afterEach, describe, expect, it, vi } from "vitest";
import type * as BotModule from "../src/bot";
import worker from "../src/index";
import { insert } from "../src/state";
import { fakeD1 } from "./fake-d1";

const { apiStub } = vi.hoisted(() => ({
  apiStub: vi.fn<(method: string) => unknown>(),
}));
vi.mock("../src/bot", async (importOriginal) => {
  const actual = await importOriginal<typeof BotModule>();
  return {
    ...actual,
    createBot: (token: string, getEnv: () => Env) => {
      const unpin = actual.createBot(token, getEnv);
      unpin.bot.api.config.use(async (_prev, method) => {
        return apiStub(method) as never;
      });
      return unpin;
    },
  };
});

afterEach(() => {
  vi.useRealTimers();
  apiStub.mockReset();
});

const env = (over: Partial<Env> = {}): Env =>
  ({
    TELOXIDE_TOKEN: "0:t",
    WEBHOOK_SECRET: "hook",
    ADMIN_KEY: "adm",
    DB: {} as D1Database,
    ...over,
  }) as Env;

const req = (path: string, headers: Record<string, string> = {}) =>
  new Request(`https://bot.example${path}`, { method: "POST", headers });

describe("endpoint gates", () => {
  it("rejects /tg without the secret", async () => {
    const res = await worker.fetch(req("/tg"), env());
    expect(res.status).toBe(401);
  });

  it("rejects /tg with a wrong secret", async () => {
    const res = await worker.fetch(
      req("/tg", { "X-Telegram-Bot-Api-Secret-Token": "nope" }),
      env(),
    );
    expect(res.status).toBe(401);
  });

  it("rejects /register without the key", async () => {
    const res = await worker.fetch(req("/register"), env());
    expect(res.status).toBe(403);
  });

  it("never lets an unset secret authenticate", async () => {
    const bare = env({
      TELOXIDE_TOKEN: undefined as unknown as string,
      WEBHOOK_SECRET: undefined as unknown as string,
      ADMIN_KEY: undefined as unknown as string,
    });
    const tg = await worker.fetch(req("/tg"), bare);
    expect(tg.status).toBe(401);
    // An unauthenticated probe is refused like any wrong key and told
    // nothing: a 500 naming the unset secret was a configuration oracle,
    // and eager Bot construction threw "Empty token!" before the key gate.
    const reg = await worker.fetch(req("/register"), bare);
    expect(reg.status).toBe(403);
    const regText = await reg.text();
    expect(regText).not.toContain("ADMIN_KEY");
    expect(regText).not.toContain("TELOXIDE_TOKEN");

    // Empty-string secrets behave the same as undefined.
    const emptyToken = env({ TELOXIDE_TOKEN: "" });
    expect((await worker.fetch(req("/register"), emptyToken)).status).toBe(403);

    // An authenticated /tg call with missing or empty TELOXIDE_TOKEN returns 503
    // instead of throwing from new Bot("").
    const tgMissingToken = await worker.fetch(
      req("/tg", { "X-Telegram-Bot-Api-Secret-Token": "hook" }),
      env({ TELOXIDE_TOKEN: undefined as unknown as string }),
    );
    expect(tgMissingToken.status).toBe(503);
    const tgEmptyToken = await worker.fetch(
      req("/tg", { "X-Telegram-Bot-Api-Secret-Token": "hook" }),
      emptyToken,
    );
    expect(tgEmptyToken.status).toBe(503);

    // The operator who does hold the key still gets the setup error.
    const unhooked = env({
      TELOXIDE_TOKEN: "",
      WEBHOOK_SECRET: undefined as unknown as string,
    });
    const keyed = await worker.fetch(req("/register", { "X-Register-Key": "adm" }), unhooked);
    expect(keyed.status).toBe(500);
    const keyedText = await keyed.text();
    expect(keyedText).toContain("TELOXIDE_TOKEN is not set");
    expect(keyedText).toContain("WEBHOOK_SECRET is not set");
  });

  it("404s everything else", async () => {
    expect((await worker.fetch(req("/nope"), env())).status).toBe(404);
  });

  it("answers /health without secrets or a body", async () => {
    const bare = env({
      WEBHOOK_SECRET: undefined as unknown as string,
      ADMIN_KEY: undefined as unknown as string,
    });
    const res = await worker.fetch(new Request("https://bot.example/health"), bare);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok");
    // GET only: a POST there is still a 404, not a second way in.
    expect((await worker.fetch(req("/health"), env())).status).toBe(404);
  });
});

describe("webhook error responses", () => {
  const autoForwardUpdate = {
    update_id: 1,
    message: {
      message_id: 7,
      date: 1,
      chat: { id: -1001, type: "supergroup", title: "Test" },
      is_automatic_forward: true,
    },
  };

  function tgRequest(secret: string): Request {
    return new Request("https://bot.example/tg", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Telegram-Bot-Api-Secret-Token": secret,
      },
      body: JSON.stringify(autoForwardUpdate),
    });
  }

  function stubTelegramApi(onUnpin: () => unknown): void {
    apiStub.mockImplementation((method: string) => {
      if (method === "getMe") {
        return {
          ok: true,
          result: { id: 42, is_bot: true, first_name: "UnpinBot", username: "unpinbot" },
        };
      }
      if (method === "unpinChatMessage") {
        return onUnpin();
      }
      throw new Error(`unexpected API method: ${method}`);
    });
  }

  it("returns 500 when auto-unpin exhausts transient Telegram errors", async () => {
    vi.useFakeTimers();
    const fake = fakeD1();
    await insert(fake.db, -1001);
    let firstAttempt!: () => void;
    const reachedUnpin = new Promise<void>((resolve) => {
      firstAttempt = resolve;
    });
    stubTelegramApi(() => {
      firstAttempt();
      throw new GrammyError(
        "Bad Gateway",
        { ok: false, error_code: 502, description: "Bad Gateway" },
        "unpinChatMessage",
        {},
      );
    });
    const pending = worker.fetch(
      tgRequest("hook-transient-tg"),
      env({ TELOXIDE_TOKEN: "1:t", WEBHOOK_SECRET: "hook-transient-tg", DB: fake.db }),
    );
    // Wait until keysMatch (WebCrypto) finishes and the first unpin attempt runs.
    await reachedUnpin;
    await vi.advanceTimersByTimeAsync(1_500);
    const res = await pending;
    expect(res.status).toBe(500);
  });

  it("returns 500 when the enabled-chat D1 lookup exhausts transient errors", async () => {
    vi.useFakeTimers();
    const fake = fakeD1();
    await insert(fake.db, -1001);
    fake.failReads = 3;
    let getMeDone!: () => void;
    const ready = new Promise<void>((resolve) => {
      getMeDone = resolve;
    });
    apiStub.mockImplementation((method: string) => {
      if (method === "getMe") {
        getMeDone();
        return {
          ok: true,
          result: { id: 42, is_bot: true, first_name: "UnpinBot", username: "unpinbot" },
        };
      }
      throw new Error(`unexpected API method: ${method}`);
    });
    const pending = worker.fetch(
      tgRequest("hook-transient-d1"),
      env({ TELOXIDE_TOKEN: "2:t", WEBHOOK_SECRET: "hook-transient-d1", DB: fake.db }),
    );
    await ready;
    await vi.advanceTimersByTimeAsync(1_500);
    const res = await pending;
    expect(res.status).toBe(500);
  });

  it("returns 200 on permanent unknown unpin errors", async () => {
    const fake = fakeD1();
    await insert(fake.db, -1001);
    stubTelegramApi(() => {
      throw new GrammyError(
        "Bad Request: nope",
        { ok: false, error_code: 400, description: "Bad Request: nope" },
        "unpinChatMessage",
        {},
      );
    });
    const res = await worker.fetch(
      tgRequest("hook-permanent"),
      env({ TELOXIDE_TOKEN: "3:t", WEBHOOK_SECRET: "hook-permanent", DB: fake.db }),
    );
    expect(res.status).toBe(200);
  });
});
