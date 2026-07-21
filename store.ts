// Storage layer backed by Cloudflare D1 (serverless SQLite). Schema is
// created via schema.sql — see README for how to apply it.

import { generateWordId } from "./words";
import { MediaKind } from "./telegram";

export interface User {
  telegramId: number;
  wordId: string;
  blocked: boolean;
}

interface UserRow {
  telegram_id: number;
  word_id: string;
  blocked: number;
}

function rowToUser(row: UserRow): User {
  return {
    telegramId: row.telegram_id,
    wordId: row.word_id,
    blocked: row.blocked !== 0,
  };
}

export async function wordIdExists(db: D1Database, id: string): Promise<boolean> {
  const row = await db
    .prepare(`SELECT 1 FROM users WHERE word_id = ? COLLATE NOCASE`)
    .bind(id)
    .first();
  return row !== null;
}

export async function getUserByTelegramId(
  db: D1Database,
  telegramId: number
): Promise<User | null> {
  const row = await db
    .prepare(`SELECT telegram_id, word_id, blocked FROM users WHERE telegram_id = ?`)
    .bind(telegramId)
    .first<UserRow>();
  return row ? rowToUser(row) : null;
}

export async function getUserByWordId(db: D1Database, wordId: string): Promise<User | null> {
  const row = await db
    .prepare(`SELECT telegram_id, word_id, blocked FROM users WHERE word_id = ? COLLATE NOCASE`)
    .bind(wordId)
    .first<UserRow>();
  return row ? rowToUser(row) : null;
}

/** Fetches the user record for telegramId, creating one with a freshly
 * generated permanent word ID if none exists yet. */
export async function getOrCreateUser(
  db: D1Database,
  telegramId: number
): Promise<{ user: User; isNew: boolean }> {
  const existing = await getUserByTelegramId(db, telegramId);
  if (existing) return { user: existing, isNew: false };

  const wordId = await generateWordId((id) => wordIdExists(db, id));
  await db
    .prepare(`INSERT INTO users (telegram_id, word_id, blocked) VALUES (?, ?, 0)`)
    .bind(telegramId, wordId)
    .run();

  return { user: { telegramId, wordId, blocked: false }, isNew: true };
}

export async function setBlocked(
  db: D1Database,
  telegramId: number,
  blocked: boolean
): Promise<boolean> {
  const res = await db
    .prepare(`UPDATE users SET blocked = ? WHERE telegram_id = ?`)
    .bind(blocked ? 1 : 0, telegramId)
    .run();
  return (res.meta.changes ?? 0) > 0;
}

/** Records a pairing between a message in the owner's chat and the
 * corresponding message in a specific user's chat, so a reply to either
 * side can be resolved to the other and threaded correctly. */
export async function saveMessageLink(
  db: D1Database,
  ownerMessageId: number,
  userTelegramId: number,
  userMessageId: number
): Promise<void> {
  await db
    .prepare(
      `INSERT OR REPLACE INTO message_links (owner_message_id, user_telegram_id, user_message_id) VALUES (?, ?, ?)`
    )
    .bind(ownerMessageId, userTelegramId, userMessageId)
    .run();
}

/** Resolves a message ID in the owner's chat to the user it relates to
 * and the corresponding message ID in that user's own chat (used when
 * the owner replies to a relayed message). */
export async function getLinkByOwnerMessage(
  db: D1Database,
  ownerMessageId: number
): Promise<{ userTelegramId: number; userMessageId: number } | null> {
  const row = await db
    .prepare(
      `SELECT user_telegram_id, user_message_id FROM message_links WHERE owner_message_id = ?`
    )
    .bind(ownerMessageId)
    .first<{ user_telegram_id: number; user_message_id: number }>();
  return row ? { userTelegramId: row.user_telegram_id, userMessageId: row.user_message_id } : null;
}

/** Resolves a message ID in a specific user's chat to the corresponding
 * message ID in the owner's chat (used when a user replies to a message
 * that was relayed to them from the owner). */
export async function getLinkByUserMessage(
  db: D1Database,
  userTelegramId: number,
  userMessageId: number
): Promise<number | null> {
  const row = await db
    .prepare(
      `SELECT owner_message_id FROM message_links WHERE user_telegram_id = ? AND user_message_id = ?`
    )
    .bind(userTelegramId, userMessageId)
    .first<{ owner_message_id: number }>();
  return row ? row.owner_message_id : null;
}

export async function getStats(db: D1Database): Promise<{ total: number; blocked: number }> {
  const totalRow = await db.prepare(`SELECT COUNT(1) as c FROM users`).first<{ c: number }>();
  const blockedRow = await db
    .prepare(`SELECT COUNT(1) as c FROM users WHERE blocked = 1`)
    .first<{ c: number }>();
  return { total: totalRow?.c ?? 0, blocked: blockedRow?.c ?? 0 };
}

// --- Media group (album) buffering ---
//
// Telegram delivers each item of an album as a separate update sharing a
// media_group_id, with no signal for when the group ends. Items are
// buffered here as they arrive; the caller schedules a short debounce
// check (see index.ts) and only the invocation that observes no newer
// item having arrived actually flushes the whole group at once.

export type MediaGroupDirection = "to_owner" | "to_user";

export interface MediaBufferItem {
  type: MediaKind;
  fileId: string;
  caption?: string;
  sourceMessageId: number;
}

interface MediaGroupRow {
  direction: MediaGroupDirection;
  target_chat_id: number;
  user_telegram_id: number;
  reply_to_message_id: number | null;
  items_json: string;
}

/** Appends an item to the buffer for mediaGroupId (creating the row if
 * this is the first item seen), and returns the timestamp written for
 * this update — the caller uses this to later check whether a newer item
 * arrived in the meantime before flushing. */
export async function bufferMediaGroupItem(
  db: D1Database,
  mediaGroupId: string,
  direction: MediaGroupDirection,
  targetChatId: number,
  userTelegramId: number,
  item: MediaBufferItem,
  replyToMessageId?: number
): Promise<number> {
  const now = Date.now();

  const existing = await db
    .prepare(`SELECT items_json, reply_to_message_id FROM media_group_buffer WHERE media_group_id = ?`)
    .bind(mediaGroupId)
    .first<{ items_json: string; reply_to_message_id: number | null }>();

  const items: MediaBufferItem[] = existing ? JSON.parse(existing.items_json) : [];
  items.push(item);

  const finalReplyTo = (existing && existing.reply_to_message_id !== null)
    ? existing.reply_to_message_id
    : replyToMessageId ?? null;

  await db
    .prepare(
      `INSERT INTO media_group_buffer
         (media_group_id, direction, target_chat_id, user_telegram_id, reply_to_message_id, items_json, updated_at, flushed)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0)
       ON CONFLICT(media_group_id) DO UPDATE SET
         items_json = excluded.items_json,
         updated_at = excluded.updated_at,
         reply_to_message_id = excluded.reply_to_message_id`
    )
    .bind(mediaGroupId, direction, targetChatId, userTelegramId, finalReplyTo, JSON.stringify(items), now)
    .run();

  return now;
}

/** Atomically claims the group for flushing if, and only if, no item has
 * updated it since expectedUpdatedAt (meaning this invocation is the one
 * that saw the last-arriving item) and it hasn't already been flushed.
 * Returns the buffered items to send, or null if this invocation should
 * do nothing (lost the race, or a newer item is still expected). */
export async function tryClaimMediaGroup(
  db: D1Database,
  mediaGroupId: string,
  expectedUpdatedAt: number
): Promise<{
  direction: MediaGroupDirection;
  targetChatId: number;
  userTelegramId: number;
  replyToMessageId: number | null;
  items: MediaBufferItem[];
} | null> {
  const claim = await db
    .prepare(
      `UPDATE media_group_buffer SET flushed = 1 WHERE media_group_id = ? AND flushed = 0 AND updated_at = ?`
    )
    .bind(mediaGroupId, expectedUpdatedAt)
    .run();

  if ((claim.meta.changes ?? 0) === 0) return null;

  const row = await db
    .prepare(
      `SELECT direction, target_chat_id, user_telegram_id, reply_to_message_id, items_json
       FROM media_group_buffer WHERE media_group_id = ?`
    )
    .bind(mediaGroupId)
    .first<MediaGroupRow>();

  if (!row) return null;

  return {
    direction: row.direction,
    targetChatId: row.target_chat_id,
    userTelegramId: row.user_telegram_id,
    replyToMessageId: row.reply_to_message_id,
    items: JSON.parse(row.items_json),
  };
}

/** Best-effort cleanup of old buffer rows so the table doesn't grow
 * unbounded. Safe to call opportunistically since it only removes rows
 * older than a day, long after any real album would have been flushed. */
export async function cleanupOldMediaGroups(db: D1Database): Promise<void> {
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  await db.prepare(`DELETE FROM media_group_buffer WHERE updated_at < ?`).bind(cutoff).run();
}
