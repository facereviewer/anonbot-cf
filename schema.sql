CREATE TABLE IF NOT EXISTS users (
  telegram_id INTEGER PRIMARY KEY,
  word_id     TEXT UNIQUE NOT NULL,
  blocked     INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS message_links (
  owner_message_id INTEGER PRIMARY KEY,
  user_telegram_id INTEGER NOT NULL,
  user_message_id  INTEGER NOT NULL,
  created_at        TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_message_links_user ON message_links(user_telegram_id, user_message_id);
CREATE INDEX IF NOT EXISTS idx_users_word_id ON users(word_id);

-- Buffers items belonging to a Telegram "media group" (album) while they
-- trickle in as separate updates, so the whole album can be relayed as a
-- single grouped message once the last item has arrived.
CREATE TABLE IF NOT EXISTS media_group_buffer (
  media_group_id       TEXT PRIMARY KEY,
  direction            TEXT NOT NULL,    -- 'to_owner' or 'to_user'
  target_chat_id       INTEGER,          -- destination chat; may be resolved later for 'to_user' groups
  user_telegram_id     INTEGER,          -- which user this group relates to; may be resolved later
  reply_to_message_id  INTEGER,          -- message id to thread the group under in the destination chat
  items_json           TEXT NOT NULL,
  updated_at           INTEGER NOT NULL, -- epoch ms; used to detect the last-arriving item
  flushed              INTEGER NOT NULL DEFAULT 0
);
