// Minimal Telegram Bot API client. Cloudflare Workers has global `fetch`,
// so no HTTP library dependency is needed.

export interface TelegramUser {
  id: number;
  is_bot: boolean;
  first_name: string;
}

export interface TelegramChat {
  id: number;
  type: string;
}

export interface TelegramPhotoSize {
  file_id: string;
  width: number;
  height: number;
  file_size?: number;
}

export interface TelegramMessage {
  message_id: number;
  from?: TelegramUser;
  chat: TelegramChat;
  text?: string;
  entities?: unknown[];
  caption?: string;
  caption_entities?: unknown[];
  media_group_id?: string;
  photo?: TelegramPhotoSize[];
  video?: { file_id: string };
  document?: { file_id: string };
  audio?: { file_id: string };
  voice?: { file_id: string };
  animation?: { file_id: string };
  reply_to_message?: TelegramMessage;
  [key: string]: unknown;
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  [key: string]: unknown;
}

interface SentMessageResult {
  message_id: number;
}

interface TelegramApiResponse<T> {
  ok: boolean;
  result?: T;
  description?: string;
}

async function callTelegramApi<T>(
  token: string,
  method: string,
  payload: Record<string, unknown>
): Promise<T | null> {
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

  const data = (await res.json()) as TelegramApiResponse<T>;
  if (!data.ok) {
    console.error(`Telegram API error on ${method}: ${data.description}`);
    return null;
  }
  return data.result ?? null;
}

/** Sends a text message. Pass parseMode="HTML" only when `text` contains
 * deliberate HTML formatting — never send user-controlled or placeholder
 * text (e.g. containing "<...>") with HTML mode, or Telegram will reject
 * it as an invalid tag. Pass `entities` instead (Telegram's raw
 * MessageEntity array) to preserve formatting from an original message
 * when appending plain text after it — entity offsets stay valid as long
 * as nothing is inserted before the original text. */
export async function sendMessage(
  token: string,
  chatId: number,
  text: string,
  parseMode?: "HTML",
  entities?: unknown[],
  replyToMessageId?: number
): Promise<SentMessageResult | null> {
  return callTelegramApi<SentMessageResult>(token, "sendMessage", {
    chat_id: chatId,
    text,
    ...(parseMode ? { parse_mode: parseMode } : {}),
    ...(entities && entities.length > 0 ? { entities } : {}),
    ...(replyToMessageId
      ? {
          reply_parameters: {
            message_id: replyToMessageId,
            allow_sending_without_reply: true,
          },
        }
      : {}),
  });
}

/** Copies a message (any type: text, photo, video, voice, document,
 * sticker, location, poll, etc.) from one chat into another, without a
 * "Forwarded from" tag — this is what keeps senders anonymous. Pass
 * replyToMessageId to thread the copy as a reply to a specific message
 * already in the destination chat (allow_sending_without_reply means it
 * still sends normally if that message was deleted). Pass caption /
 * captionEntities to override the caption on a media message that
 * supports one (photo, video, document, audio, voice, animation) — only
 * pass these for message types known to support captions, since Telegram
 * rejects the caption param on types that don't (text, sticker, etc). */
export async function copyMessage(
  token: string,
  chatId: number,
  fromChatId: number,
  messageId: number,
  replyToMessageId?: number,
  caption?: string,
  captionEntities?: unknown[]
): Promise<SentMessageResult | null> {
  return callTelegramApi<SentMessageResult>(token, "copyMessage", {
    chat_id: chatId,
    from_chat_id: fromChatId,
    message_id: messageId,
    ...(caption !== undefined ? { caption } : {}),
    ...(caption !== undefined && captionEntities && captionEntities.length > 0
      ? { caption_entities: captionEntities }
      : {}),
    ...(replyToMessageId
      ? {
          reply_parameters: {
            message_id: replyToMessageId,
            allow_sending_without_reply: true,
          },
        }
      : {}),
  });
}

export type MediaKind = "photo" | "video" | "document" | "audio";

export interface InputMediaItem {
  type: MediaKind;
  media: string;
  caption?: string;
  caption_entities?: unknown[];
}

/** True if this message is a type that supports a caption at all (photo,
 * video, document, audio, voice, animation/GIF) — used to decide whether
 * we can append the sender's word ID into the caption via copyMessage's
 * caption override, versus needing a separate header message for types
 * that carry no text at all (sticker, video note, location, poll, etc). */
export function hasCaptionCapableMedia(msg: TelegramMessage): boolean {
  return Boolean(msg.photo || msg.video || msg.document || msg.audio || msg.voice || msg.animation);
}

/** Extracts the file_id and kind from a photo/video/document/audio
 * message, picking the largest available size for photos. Returns null
 * for message types we don't relay as media (text, stickers handled via
 * copyMessage instead, etc.). Restricted to the four types Telegram
 * allows inside a media group / sendMediaGroup (voice and animation
 * cannot be grouped, so they're excluded here even though they support
 * captions individually). */
export function extractMediaItem(msg: TelegramMessage): { type: MediaKind; fileId: string } | null {
  if (msg.photo && msg.photo.length > 0) {
    return { type: "photo", fileId: msg.photo[msg.photo.length - 1].file_id };
  }
  if (msg.video) return { type: "video", fileId: msg.video.file_id };
  if (msg.document) return { type: "document", fileId: msg.document.file_id };
  if (msg.audio) return { type: "audio", fileId: msg.audio.file_id };
  return null;
}

/** Sends a set of previously-received media items as a single grouped
 * album (Telegram has no "copy a media group" method, so we reconstruct
 * it from each item's file_id, which remains valid for the same bot to
 * reuse without re-uploading). */
export async function sendMediaGroup(
  token: string,
  chatId: number,
  media: InputMediaItem[],
  replyToMessageId?: number
): Promise<SentMessageResult[] | null> {
  return callTelegramApi<SentMessageResult[]>(token, "sendMediaGroup", {
    chat_id: chatId,
    media,
    ...(replyToMessageId
      ? {
          reply_parameters: {
            message_id: replyToMessageId,
            allow_sending_without_reply: true,
          },
        }
      : {}),
  });
}

export async function setWebhook(
  token: string,
  url: string,
  secretToken: string
): Promise<unknown> {
  return callTelegramApi(token, "setWebhook", {
    url,
    secret_token: secretToken,
    allowed_updates: ["message"],
  });
}

export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
