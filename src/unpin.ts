//! Auto-unpin handling, retry primitives, permission predicates, and the
//! message-routing branch — ported from the Rust release (src/unpin.rs)
//! with identical failure semantics.

import { GrammyError, HttpError } from "grammy";
import type { Context } from "grammy";
import type { Chat, ChatMember, Message } from "@grammyjs/types";

import { resolve } from "./i18n";
import * as state from "./state";

/** Middleware continuation — grammY's `next` minus its error overload. */
type Next = () => Promise<void>;

/** Maximum attempts for a Telegram call retried on transient failures. */
export const MAX_ATTEMPTS = 3;

/** Backoff before each retry after the first: one entry fewer than
 * MAX_ATTEMPTS, because three attempts sleep twice. Past the end of the
 * array withRetry falls back to a fixed 1000 ms, so raising MAX_ATTEMPTS
 * costs a last wait, not no wait. */
const BACKOFF_MS = [500, 1000];

/** Backoff before retrying `message to unpin not found`: Telegram's
 * automatic pin of an auto-forwarded channel post can land slightly after
 * the webhook delivers the message, so we retry before treating it as
 * already unpinned. */
const NOT_PINNED_BACKOFF_MS = [1000, 2000];

/** Bot API descriptions that mean "the same request may well succeed if
 * repeated": Telegram's own gateway and server failures. */
const TRANSIENT_API_ERRORS = [
  "Bad Gateway",
  "Gateway Timeout",
  "Internal Server Error",
  "Service Unavailable",
];

// Exact Bot API descriptions, mirrored from the Rust release's teloxide
// ApiError variants (teloxide-core/src/errors.rs) so the failure
// classification carries over verbatim.
const ERR_NOT_ENOUGH_RIGHTS = [
  "Bad Request: not enough rights to pin a message",
  "Bad Request: not enough rights to manage pinned messages in the chat",
];
const ERR_CHAT_NOT_FOUND = "Bad Request: chat not found";
const ERR_MESSAGE_ID_INVALID = "Bad Request: MESSAGE_ID_INVALID";
const ERR_NOT_PINNED = "message to unpin not found";

/** Whether repeating the exact same request could succeed: a flood-wait
 * (429), a 5xx or gateway Bot API error, an `HttpError` (how grammY wraps
 * every failed `fetch()` — including workerd's "Network connection lost."
 * and non-JSON gateway responses), or a transient D1 `Error`.
 *
 * JavaScript bug error types (TypeError, ReferenceError, RangeError,
 * SyntaxError) and non-Error throws return false so worker bugs fail fast
 * instead of hiding behind retries. */
export function transientFailure(err: unknown): boolean {
  if (err instanceof GrammyError) {
    if (err.error_code === 429 || err.error_code >= 500) return true;
    return TRANSIENT_API_ERRORS.some((s) => err.description.includes(s));
  }
  if (err instanceof HttpError) return true;
  if (!(err instanceof Error)) return false;
  return !(
    err instanceof TypeError ||
    err instanceof ReferenceError ||
    err instanceof RangeError ||
    err instanceof SyntaxError
  );
}

/** Telegram's demanded 429 pause in seconds, if this is a flood-wait. */
function retryAfterSeconds(err: unknown): number | null {
  return err instanceof GrammyError && err.error_code === 429
    ? (err.parameters?.retry_after ?? null)
    : null;
}

/** Runs `fn` up to MAX_ATTEMPTS times, retrying transient failures: a 429
 * waits exactly as long as Telegram demands (sharing the attempt budget),
 * other transients wait the fixed backoff. Any other error is returned
 * immediately.
 *
 * ponytail: the 429 sleep is deliberately uncapped, and that is what saves
 * the post. A flood-wait longer than the webhook's 30 s budget
 * (timeoutMilliseconds in index.ts) kills the request instead of answering
 * it, and the onTimeout: "throw" there turns that into a 5xx — so Telegram
 * redelivers the update and the unpin succeeds on a later delivery.
 * Capping the sleep would let the request finish inside the budget, answer
 * 200, and leave the post pinned forever. The fix that needs no response to
 * wait on a sleep is waitUntil, but it is not reachable from here: the
 * cloudflare-mod adapter's handler takes the request alone and drops the
 * ExecutionContext, so getting one means driving bot.handleUpdate directly
 * instead of webhookCallback. */
export async function withRetry<T>(fn: () => Promise<T>): Promise<T> {
  let attempt = 0;
  for (;;) {
    try {
      return await fn();
    } catch (err) {
      if (!transientFailure(err) || attempt + 1 >= MAX_ATTEMPTS) throw err;
      const retryAfter = retryAfterSeconds(err);
      const delay = retryAfter !== null ? retryAfter * 1000 : (BACKOFF_MS[attempt] ?? 1000);
      attempt += 1;
      await new Promise<void>((resolve) => setTimeout(() => resolve(), delay));
    }
  }
}

/** True when the message is a channel post that Telegram auto-forwarded
 * into this discussion group — the exact wire flag the Rust dispatcher's
 * `is_automatic_forward` filter read. Manually forwarded posts stay pinned. */
export function isAutomaticForward(msg: Message): boolean {
  return msg.is_automatic_forward === true;
}

/** The [oldId, newId] pair a chat-migration service message moves the
 * enabled set between, or null for an ordinary message. */
export function migrationPair(msg: Message): [number, number] | null {
  // The service message in the upgraded supergroup names the old group.
  if (msg.migrate_from_chat_id !== undefined) {
    return [msg.migrate_from_chat_id, msg.chat.id];
  }
  // Legacy shape: the last message in the old group names the new one.
  if (msg.migrate_to_chat_id !== undefined) {
    return [msg.chat.id, msg.migrate_to_chat_id];
  }
  return null;
}

/** Whether `member` may run privileged commands (owner or administrator).
 * An anonymous group admin has no real user to look up and never reaches
 * this predicate. */
export function isPrivileged(member: ChatMember): boolean {
  return member.status === "creator" || member.status === "administrator";
}

/** Whether the bot itself can unpin in `chat`, given its membership there
 * and — consulted for basic groups only — the chat's default pin permission. */
export function botCanUnpin(chat: Chat, member: ChatMember, defaultCanPin: boolean): boolean {
  if (chat.type !== "supergroup" && chat.type !== "group") return false;
  // A creator holds every right implicitly, and needs no default
  // permission: reading the admin record as if the bot were an ordinary
  // administrator answers false where Telegram would answer yes — which
  // costs a /enable outright, and myChatMember turns into a removal.
  if (member.status === "creator") return true;
  if (chat.type === "supergroup") {
    return member.status === "administrator" && member.can_pin_messages === true;
  }
  // An administrator bot in a basic group carries no can_pin_messages of
  // its own, so the right lives in the chat's default permissions.
  return member.status === "administrator" && defaultCanPin;
}

/** The default member permission to pin when `chat` is a basic group —
 * false without an API call for any other chat type. Retried like every
 * other Bot API call here: a transient failure would otherwise cost the
 * caller a /enable, or a my_chat_member update, outright. */
export async function basicGroupCanPin(ctx: Context, chat: Chat): Promise<boolean> {
  if (chat.type !== "group") return false;
  const full = await withRetry(() => ctx.api.getChat(chat.id));
  return full.permissions?.can_pin_messages === true;
}

/** What an `unpinChatMessage` failure means for unpinWithRetry — classified
 * by the only thing the caller can do about it. */
export type UnpinFailure =
  | { kind: "migrated"; newId: number }
  | { kind: "noRights" }
  | { kind: "chatGone" }
  | { kind: "notPinned" }
  | { kind: "alreadyDone" }
  | { kind: "fatal" };

/** Classifies an unpin failure. Telegram reports some of these ambiguously,
 * so this mapping is the contract unpinWithRetry relies on. */
export function classify(err: unknown): UnpinFailure {
  if (err instanceof GrammyError) {
    const newId = err.parameters?.migrate_to_chat_id;
    if (typeof newId === "number") return { kind: "migrated", newId };
    if (ERR_NOT_ENOUGH_RIGHTS.includes(err.description)) {
      return { kind: "noRights" };
    }
    if (err.description === ERR_CHAT_NOT_FOUND) return { kind: "chatGone" };
    // The message is not pinned right now — either Telegram's auto-pin has
    // not propagated yet, or an admin already unpinned it.
    if (err.description.includes(ERR_NOT_PINNED)) {
      return { kind: "notPinned" };
    }
    // The message itself is gone or invalid; retrying cannot help.
    if (err.description.includes(ERR_MESSAGE_ID_INVALID)) {
      return { kind: "alreadyDone" };
    }
  }
  return { kind: "fatal" };
}

/** Handler for automatically forwarded channel posts: unpins them in
 * enabled chats only. The read is retried like every Telegram call: it is
 * the one place where a transient failure costs an update that never comes
 * back, since the handler's throw is answered 200 and the post would stay
 * pinned forever. */
export async function autoUnpin(ctx: Context, env: Env): Promise<void> {
  const msg = ctx.message!;
  if (!(await withRetry(() => state.has(env.DB, msg.chat.id)))) {
    console.debug(`chat ${msg.chat.id} is not enabled; skipping unpin`);
    return;
  }
  console.info(`auto-forwarded channel post ${msg.message_id} in chat ${msg.chat.id}; unpinning`);
  await unpinWithRetry(ctx, env, msg.chat.id, msg.message_id);
}

/** Unpins `message_id` with retry; follows the chat across a group →
 * supergroup migration by moving the enabled entry. */
async function unpinWithRetry(
  ctx: Context,
  env: Env,
  chatId: number,
  messageId: number,
): Promise<void> {
  let target = chatId;
  let migrated = false;
  let notPinnedAttempt = 0;
  for (;;) {
    try {
      await withRetry(() => ctx.api.unpinChatMessage(target, messageId));
      console.info(`unpinned message ${messageId} in chat ${target}`);
      return;
    } catch (err) {
      const failure = classify(err);
      if (failure.kind === "migrated") {
        if (migrated) {
          console.error(`chat ${target} migrated twice; giving up`);
          return;
        }
        console.info(`chat ${target} migrated to ${failure.newId}; migrating state`);
        try {
          const moved = await withRetry(() => state.replace(env.DB, target, failure.newId));
          if (moved) {
            console.info(`enabled state migrated ${target} -> ${failure.newId}`);
          } else {
            console.warn(`chat ${target} was not in enabled state during migration`);
          }
        } catch (e) {
          console.error(`failed to persist migration ${target} -> ${failure.newId}: ${e}`);
        }
        migrated = true;
        notPinnedAttempt = 0;
        target = failure.newId;
        continue;
      }
      if (failure.kind === "noRights") {
        try {
          await withRetry(() => state.remove(env.DB, target));
        } catch (e) {
          console.error(`failed to persist disable for chat ${target}: ${e}`);
        }
        console.warn(
          `bot lacks pin rights in chat ${target}; disabled — re-run /enable after granting them`,
        );
        return;
      }
      if (failure.kind === "chatGone") {
        try {
          await withRetry(() => state.remove(env.DB, target));
        } catch (e) {
          console.error(`failed to persist disable for chat ${target}: ${e}`);
        }
        console.warn(`chat ${target} not found while unpinning; disabled`);
        return;
      }
      if (failure.kind === "notPinned") {
        const delay = NOT_PINNED_BACKOFF_MS[notPinnedAttempt];
        if (delay !== undefined) {
          notPinnedAttempt += 1;
          console.debug(
            `message ${messageId} in chat ${target} not yet pinned; retrying in ${delay}ms`,
          );
          await new Promise<void>((resolve) => setTimeout(() => resolve(), delay));
          continue;
        }
        console.debug(`message ${messageId} in chat ${target} is not pinned`);
        return;
      }
      if (failure.kind === "alreadyDone") {
        console.debug(`message ${messageId} in chat ${target} is not pinned`);
        return;
      }
      console.error(`unpin failed in chat ${target}: ${err}`);
      // Rethrow exhausted transient failures so the webhook answers 500 and
      // Telegram redelivers the update instead of leaving the post pinned.
      if (transientFailure(err)) throw err;
      return;
    }
  }
}

/** Keeps the enabled set following a basic group upgraded to a supergroup. */
export async function chatMigrated(ctx: Context, env: Env): Promise<void> {
  const pair = migrationPair(ctx.message!);
  if (pair === null) return; // the router filtered on the same condition
  const [oldId, newId] = pair;
  try {
    const moved = await withRetry(() => state.replace(env.DB, oldId, newId));
    if (moved) {
      console.info(`chat ${oldId} upgraded to ${newId}; migrating enabled state`);
    } else {
      console.debug(`chat ${oldId} was not enabled; nothing to migrate to ${newId}`);
    }
  } catch (e) {
    console.error(`failed to persist migration ${oldId} -> ${newId}: ${e}`);
  }
}

/** Keeps enabled state honest when the bot's own rights change. Telegram
 * pushes my_chat_member on promotion, demotion, and removal; /enable checks
 * the rights once, so without this a revoked pin right would leave the chat
 * "enabled" forever. */
export async function myChatMember(ctx: Context, env: Env): Promise<void> {
  // Guaranteed by the my_chat_member filter; the getter's type still allows
  // undefined because it exists on every update context.
  const upd = ctx.myChatMember!;
  const chatId = upd.chat.id;
  // Retried like the rest: an unreadable enabled set is a rights change
  // that silently never happens, leaving a chat enabled after its pin
  // right was revoked.
  if (!(await withRetry(() => state.has(env.DB, chatId)))) return;
  const member = upd.new_chat_member;
  let defaultCanPin = false;
  // Only an administrator in a basic group depends on the chat's default
  // permissions; left/kicked/member/restricted already cannot unpin, so a
  // getChat call there would be both unnecessary and a failure hazard.
  if (upd.chat.type === "group" && member.status === "administrator") {
    try {
      defaultCanPin = await basicGroupCanPin(ctx, upd.chat);
    } catch (err) {
      console.warn(`getChat failed for chat ${chatId} on rights change: ${err}`);
      return; // a transient failure must not flip state
    }
  }
  if (botCanUnpin(upd.chat, member, defaultCanPin)) return;
  try {
    if (!(await withRetry(() => state.remove(env.DB, chatId)))) return;
  } catch (err) {
    console.error(`failed to persist disable for chat ${chatId}: ${err}`);
    return;
  }
  console.info(`chat ${chatId} disabled: the bot can no longer unpin there`);
  const lang = resolve(upd.from.language_code);
  try {
    await ctx.api.sendMessage(chatId, lang.error.rights_revoked);
  } catch (err) {
    console.debug(`could not announce disabled state in chat ${chatId}: ${err}`);
  }
}

/** The Rust dispatcher's message branch, in order: auto-unpin, chat
 * migration, then fall through to the command handlers. */
export async function routeMessage(ctx: Context, env: Env, next: Next): Promise<void> {
  const msg = ctx.message;
  if (msg === undefined) return next(); // unreachable under the "message" filter
  if (isAutomaticForward(msg)) {
    await autoUnpin(ctx, env);
    return;
  }
  if (migrationPair(msg) !== null) {
    await chatMigrated(ctx, env);
    return;
  }
  await next();
}
