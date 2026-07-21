// Anonymous Telegram inbox bot — Cloudflare Workers version.
// Telegram delivers updates via an HTTPS webhook (no long polling on
// Workers, since there's no persistent process). See README for setup.

import {
  TelegramMessage,
  TelegramUpdate,
  InputMediaItem,
  sendMessage,
  copyMessage,
  sendMediaGroup,
  hasCaptionCapableMedia,
  extractMediaItem,
  setWebhook,
  escapeHtml,
} from "./telegram";
import {
  User,
  MediaBufferItem,
  MediaGroupDirection,
  getOrCreateUser,
  getUserByTelegramId,
  getUserByWordId,
  getLinkByOwnerMessage,
  getLinkByUserMessage,
  getStats,
  saveMessageLink,
  setBlocked,
  bufferMediaGroupItem,
  tryClaimMediaGroup,
  cleanupOldMediaGroups,
} from "./store";

export interface Env {
  DB: D1Database;
  TELEGRAM_BOT_TOKEN: string;
  OWNER_ID: string;
  WEBHOOK_SECRET: string;
}

// How long to wait after the last-seen item of an album before assuming
// no more items are coming and relaying the whole group at once. Telegram
// typically delivers all items of an album within a few hundred ms of
// each other, so 1.5s gives comfortable margin without adding much delay.
const MEDIA_GROUP_DEBOUNCE_MS = 1500;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/") {
      return new Response("Anonymous Telegram bot is running.", { status: 200 });
    }

    // Convenience one-time setup: visit this URL once after deploying to
    // register the webhook with Telegram, instead of building the
    // setWebhook curl call by hand.
    if (request.method === "GET" && url.pathname === "/setup") {
      const provided = url.searchParams.get("secret");
      if (provided !== env.WEBHOOK_SECRET) {
        return new Response("Unauthorized", { status: 401 });
      }
      const webhookUrl = `${url.origin}/webhook`;
      const result = await setWebhook(env.TELEGRAM_BOT_TOKEN, webhookUrl, env.WEBHOOK_SECRET);
      return new Response(`Webhook set to ${webhookUrl}\n${JSON.stringify(result)}`, {
        status: 200,
        headers: { "Content-Type": "text/plain" },
      });
    }

    if (request.method === "POST" && url.pathname === "/webhook") {
      // Telegram echoes back the secret_token we registered in setWebhook
      // on every request, so we can verify requests actually come from
      // Telegram and not some random POST to a guessed URL.
      const secretHeader = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
      if (secretHeader !== env.WEBHOOK_SECRET) {
        return new Response("Unauthorized", { status: 401 });
      }

      let update: TelegramUpdate;
      try {
        update = await request.json();
      } catch {
        return new Response("Bad Request", { status: 400 });
      }

      try {
        await handleUpdate(update, env, ctx);
      } catch (err) {
        console.error("handleUpdate error:", err);
      }

      // Best-effort, low-frequency cleanup of old media group buffer rows.
      // Doesn't block the response.
      if (Math.random() < 0.02) {
        ctx.waitUntil(cleanupOldMediaGroups(env.DB));
      }

      // Always return 200 so Telegram doesn't retry-storm us on errors we
      // already logged.
      return new Response("OK", { status: 200 });
    }

    return new Response("Not Found", { status: 404 });
  },
};

async function handleUpdate(update: TelegramUpdate, env: Env, ctx: ExecutionContext): Promise<void> {
  const msg = update.message;
  if (!msg) return;

  const ownerId = Number(env.OWNER_ID);

  if (msg.chat.id === ownerId) {
    await handleOwnerMessage(env, ctx, ownerId, msg);
  } else {
    await handleUserMessage(env, ctx, ownerId, msg);
  }
}

function parseCommand(text: string | undefined): { command: string; args: string } | null {
  if (!text || !text.startsWith("/")) return null;
  const firstSpace = text.indexOf(" ");
  const first = firstSpace === -1 ? text : text.slice(0, firstSpace);
  const command = first.slice(1).split("@")[0].toLowerCase();
  const args = firstSpace === -1 ? "" : text.slice(firstSpace + 1).trim();
  return { command, args };
}

/** Processes a message from a regular (non-owner) user: registers/looks
 * up their permanent word ID and relays the message to the owner, unless
 * they've been blocked. */
async function handleUserMessage(
  env: Env,
  ctx: ExecutionContext,
  ownerId: number,
  msg: TelegramMessage
): Promise<void> {
  const fromId = msg.from?.id;
  if (fromId === undefined) return;

  const { user, isNew } = await getOrCreateUser(env.DB, fromId);
  const token = env.TELEGRAM_BOT_TOKEN;

  const cmd = parseCommand(msg.text);
  if (cmd) {
    switch (cmd.command) {
      case "start":
        await sendMessage(
          token,
          msg.chat.id,
          `👋 Welcome! Any message you send here will be forwarded anonymously to the recipient.\n\n` +
            `Your permanent anonymous ID is:\n<b>${escapeHtml(user.wordId)}</b>\n\n` +
            `You can send text, photos, videos, voice notes, documents, stickers, ` +
            `locations, albums, or anything else Telegram supports — it will all be relayed.`,
          "HTML"
        );
        return;
      case "id":
        await sendMessage(
          token,
          msg.chat.id,
          `Your permanent anonymous ID is: <b>${escapeHtml(user.wordId)}</b>`,
          "HTML"
        );
        return;
      case "help":
        await sendMessage(
          token,
          msg.chat.id,
          "Just send any message and it will be relayed anonymously. Use /id to see your permanent ID."
        );
        return;
      default:
        await sendMessage(token, msg.chat.id, "Unknown command. Try /help.");
        return;
    }
  }

  if (user.blocked) {
    await sendMessage(token, msg.chat.id, "🚫 You have been blocked from sending messages.");
    return;
  }

  if (isNew) {
    console.log(`new user registered: ${user.wordId} (telegram id ${user.telegramId})`);
  }

  // Album items arrive as separate updates sharing a media_group_id —
  // buffer them and relay the whole album at once instead of one by one.
  if (msg.media_group_id) {
    const item = extractMediaItem(msg);
    if (!item) return; // not a groupable media type; nothing sensible to do

    let replyToOwnerId: number | undefined;
    if (msg.reply_to_message) {
      const linked = await getLinkByUserMessage(env.DB, user.telegramId, msg.reply_to_message.message_id);
      if (linked !== null) replyToOwnerId = linked;
    }

    const bufferItem: MediaBufferItem = {
      type: item.type,
      fileId: item.fileId,
      caption: msg.caption,
      sourceMessageId: msg.message_id,
    };

    const updatedAt = await bufferMediaGroupItem(
      env.DB,
      msg.media_group_id,
      "to_owner",
      ownerId,
      user.telegramId,
      bufferItem,
      replyToOwnerId
    );
    ctx.waitUntil(scheduleMediaGroupFlush(env, msg.media_group_id, updatedAt));
    return;
  }

  await relayUserMessageToOwner(env, ownerId, user, msg);
}

/** Relays a single (non-album) message from a user to the owner. The
 * sender's word ID is appended directly onto the message itself — into
 * the text for plain text messages, or into the caption for media types
 * that support one — rather than sent as a separate message. Only
 * message types with no text-carrying capability at all (stickers,
 * video notes, locations, polls, etc.) fall back to a short separate
 * header, since there's no Telegram field to attach it to otherwise. */
async function relayUserMessageToOwner(
  env: Env,
  ownerId: number,
  user: User,
  msg: TelegramMessage
): Promise<void> {
  const token = env.TELEGRAM_BOT_TOKEN;
  const tag = `✉️ ${user.wordId}`;

  let replyToOwnerId: number | undefined;
  if (msg.reply_to_message) {
    const linked = await getLinkByUserMessage(env.DB, user.telegramId, msg.reply_to_message.message_id);
    if (linked !== null) replyToOwnerId = linked;
  }

  if (msg.text !== undefined) {
    const combinedText = `${msg.text}\n\n${tag}`;
    const sent = await sendMessage(token, ownerId, combinedText, undefined, msg.entities, replyToOwnerId);
    if (!sent) {
      await sendMessage(token, msg.chat.id, "⚠️ Sorry, your message couldn't be delivered. Please try again.");
      return;
    }
    await saveMessageLink(env.DB, sent.message_id, user.telegramId, msg.message_id);
    return;
  }

  if (hasCaptionCapableMedia(msg)) {
    const combinedCaption = msg.caption ? `${msg.caption}\n\n${tag}` : tag;
    const copied = await copyMessage(
      token,
      ownerId,
      msg.chat.id,
      msg.message_id,
      replyToOwnerId,
      combinedCaption,
      msg.caption_entities
    );
    if (!copied) {
      await sendMessage(token, msg.chat.id, "⚠️ Sorry, your message couldn't be delivered. Please try again.");
      return;
    }
    await saveMessageLink(env.DB, copied.message_id, user.telegramId, msg.message_id);
    return;
  }

  // Fallback for types that carry no text at all (sticker, video note,
  // location, contact, poll, dice, venue, ...): a short separate header
  // is unavoidable here since Telegram gives these no caption field.
  const header = await sendMessage(token, ownerId, tag);
  if (header) {
    await saveMessageLink(env.DB, header.message_id, user.telegramId, msg.message_id);
  }
  const copied = await copyMessage(token, ownerId, msg.chat.id, msg.message_id, replyToOwnerId);
  if (!copied) {
    await sendMessage(token, msg.chat.id, "⚠️ Sorry, your message couldn't be delivered. Please try again.");
    return;
  }
  await saveMessageLink(env.DB, copied.message_id, user.telegramId, msg.message_id);
}

/** Processes a message from the bot owner: commands like /block and
 * /unblock, or a reply to a relayed message which should be delivered
 * back to the original anonymous sender. */
async function handleOwnerMessage(
  env: Env,
  ctx: ExecutionContext,
  ownerId: number,
  msg: TelegramMessage
): Promise<void> {
  const token = env.TELEGRAM_BOT_TOKEN;

  const cmd = parseCommand(msg.text);
  if (cmd) {
    switch (cmd.command) {
      case "start":
      case "help":
        await sendMessage(token, ownerId, ownerHelpText());
        return;
      case "stats": {
        const { total, blocked } = await getStats(env.DB);
        await sendMessage(token, ownerId, `👥 Users: ${total}\n🚫 Blocked: ${blocked}`);
        return;
      }
      case "block":
        await handleBlockCommand(env, msg, true, cmd.args);
        return;
      case "unblock":
        await handleBlockCommand(env, msg, false, cmd.args);
        return;
      default:
        await sendMessage(token, ownerId, "Unknown command. " + ownerHelpText());
        return;
    }
  }

  if (!msg.reply_to_message) {
    await sendMessage(
      token,
      ownerId,
      "ℹ️ Reply to a relayed message to answer that user.\n\n" + ownerHelpText()
    );
    return;
  }

  const link = await getLinkByOwnerMessage(env.DB, msg.reply_to_message.message_id);
  if (!link) {
    await sendMessage(
      token,
      ownerId,
      "⚠️ I couldn't find who that message was from (it may be too old or not a relayed message)."
    );
    return;
  }

  // Album items arrive as separate updates — buffer them per direction
  // just like the user->owner path, then flush the whole album at once.
  if (msg.media_group_id) {
    const item = extractMediaItem(msg);
    if (!item) return; // not a groupable media type

    const bufferItem: MediaBufferItem = {
      type: item.type,
      fileId: item.fileId,
      caption: msg.caption,
      sourceMessageId: msg.message_id,
    };

    const updatedAt = await bufferMediaGroupItem(
      env.DB,
      msg.media_group_id,
      "to_user",
      link.userTelegramId,
      link.userTelegramId,
      bufferItem,
      link.userMessageId
    );
    ctx.waitUntil(scheduleMediaGroupFlush(env, msg.media_group_id, updatedAt));
    return;
  }

  const copied = await copyMessage(token, link.userTelegramId, ownerId, msg.message_id, link.userMessageId);
  if (!copied) {
    await sendMessage(
      token,
      ownerId,
      "⚠️ Failed to deliver your reply. The user may have blocked or never started the bot."
    );
    return;
  }

  await saveMessageLink(env.DB, msg.message_id, link.userTelegramId, copied.message_id);
}

/** Waits out the debounce window, then — only if this invocation is the
 * one that observed no newer item arriving in the meantime, and only
 * once — sends the whole buffered album in one go. */
async function scheduleMediaGroupFlush(env: Env, mediaGroupId: string, updatedAt: number): Promise<void> {
  await sleep(MEDIA_GROUP_DEBOUNCE_MS);

  const claimed = await tryClaimMediaGroup(env.DB, mediaGroupId, updatedAt);
  if (!claimed) return; // a newer item arrived, or another invocation already flushed

  await flushMediaGroup(env, claimed);
}

async function flushMediaGroup(
  env: Env,
  claimed: {
    direction: MediaGroupDirection;
    targetChatId: number;
    userTelegramId: number;
    replyToMessageId: number | null;
    items: MediaBufferItem[];
  }
): Promise<void> {
  const token = env.TELEGRAM_BOT_TOKEN;
  const ownerId = Number(env.OWNER_ID);

  if (claimed.items.length === 0) return;

  let media: InputMediaItem[];

  if (claimed.direction === "to_owner") {
    const user = await getUserByTelegramId(env.DB, claimed.userTelegramId);
    const tag = `✉️ ${user ? user.wordId : "unknown"}`;
    const existingCaption = claimed.items.find((it) => it.caption)?.caption;
    const combinedCaption = existingCaption ? `${existingCaption}\n\n${tag}` : tag;

    media = claimed.items.map((it, i) => ({
      type: it.type,
      media: it.fileId,
      ...(i === 0 ? { caption: combinedCaption } : {}),
    }));
  } else {
    media = claimed.items.map((it) => ({
      type: it.type,
      media: it.fileId,
      ...(it.caption ? { caption: it.caption } : {}),
    }));
  }

  const sent = await sendMediaGroup(token, claimed.targetChatId, media, claimed.replyToMessageId ?? undefined);

  if (!sent) {
    const failureChatId = claimed.direction === "to_owner" ? claimed.userTelegramId : ownerId;
    const failureText =
      claimed.direction === "to_owner"
        ? "⚠️ Sorry, your album couldn't be delivered. Please try again."
        : "⚠️ Failed to deliver your album. The user may have blocked or never started the bot.";
    await sendMessage(token, failureChatId, failureText);
    return;
  }

  for (let i = 0; i < sent.length && i < claimed.items.length; i++) {
    if (claimed.direction === "to_owner") {
      await saveMessageLink(env.DB, sent[i].message_id, claimed.userTelegramId, claimed.items[i].sourceMessageId);
    } else {
      await saveMessageLink(env.DB, claimed.items[i].sourceMessageId, claimed.userTelegramId, sent[i].message_id);
    }
  }
}

/** Handles both "/block <word-id>" (with an argument) and "/block" sent
 * as a reply to a relayed message. */
async function handleBlockCommand(
  env: Env,
  msg: TelegramMessage,
  blocked: boolean,
  arg: string
): Promise<void> {
  const token = env.TELEGRAM_BOT_TOKEN;
  const verb = blocked ? "block" : "unblock";
  let user: User | null = null;

  if (arg) {
    user = await getUserByWordId(env.DB, arg);
  } else if (msg.reply_to_message) {
    const link = await getLinkByOwnerMessage(env.DB, msg.reply_to_message.message_id);
    if (link) user = await getUserByTelegramId(env.DB, link.userTelegramId);
  } else {
    await sendMessage(
      token,
      msg.chat.id,
      `Usage: /${verb} <word-id>, or reply to a relayed message with /${verb}`
    );
    return;
  }

  if (!user) {
    await sendMessage(token, msg.chat.id, "⚠️ User not found.");
    return;
  }

  const ok = await setBlocked(env.DB, user.telegramId, blocked);
  if (!ok) {
    await sendMessage(token, msg.chat.id, "⚠️ Failed to update user.");
    return;
  }

  await sendMessage(
    token,
    msg.chat.id,
    `✅ ${user.wordId} has been ${blocked ? "blocked" : "unblocked"}.`
  );
}

function ownerHelpText(): string {
  return (
    "Commands:\n" +
    "• Reply to any relayed message to answer that user\n" +
    "• /block <word-id> — block a user (or reply with /block)\n" +
    "• /unblock <word-id> — unblock a user (or reply with /unblock)\n" +
    "• /stats — show user counts"
  );
}
