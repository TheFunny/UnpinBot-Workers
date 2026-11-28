import { describe, expect, it } from "vitest";
import worker from "../src/index";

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
