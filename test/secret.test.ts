//! Credential comparison — the gate in front of /tg and /register.

import { describe, expect, it } from "vitest";

import { keysMatch } from "../src/secret";

describe("keysMatch", () => {
  it("accepts an identical key and rejects any other", async () => {
    expect(await keysMatch("s3cret", "s3cret")).toBe(true);
    expect(await keysMatch("s3cret", "s3creT")).toBe(false);
    expect(await keysMatch("s3cret", "s3cre")).toBe(false);
    expect(await keysMatch("s3cret", "s3cretx")).toBe(false);
    // prefix/extension: no early exit on the first differing byte
    expect(await keysMatch("aXc", "abc")).toBe(false);
  });

  it("never authenticates an absent header", async () => {
    expect(await keysMatch("", "s3cret")).toBe(false);
  });

  it("never authenticates when the secret is unset or empty", async () => {
    // An unset binding arrives as undefined at runtime even though Env
    // types it as string; guard before hashing so empty strings never match.
    expect(await keysMatch("s3cret", undefined as unknown as string)).toBe(false);
    expect(await keysMatch("", undefined as unknown as string)).toBe(false);
    expect(await keysMatch("", "")).toBe(false);
  });
});
