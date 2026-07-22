-- Adds support for: richer /stats, per-user message counters and first-
-- response-time tracking, canned replies (/faq), owner-customizable
-- welcome/help text, and /newid (regenerate anonymous ID with a 3-option
-- picker).
--
-- Run this ONCE after pulling these changes:
--   npm run db:migrate:features:remote   (and :features:local for dev)
--
-- For a brand-new setup, run schema.sql first, then this file, in that
-- order — both are needed.
--
-- NOTE: the ALTER TABLE statements below are not safe to re-run (SQLite
-- has no "ADD COLUMN IF NOT EXISTS"). If you accidentally run this twice
-- you'll see "duplicate column name" errors — that's harmless and just
-- means it already applied; no data is lost.

ALTER TABLE users ADD COLUMN message_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN created_at_ms INTEGER;
ALTER TABLE users ADD COLUMN last_message_at_ms INTEGER;
ALTER TABLE users ADD COLUMN first_replied_at_ms INTEGER;
ALTER TABLE users ADD COLUMN first_response_seconds INTEGER;

-- Per-day message counts, used for the "today" / "last 7 days" figures
-- in /stats. Keyed by UTC date string (YYYY-MM-DD).
CREATE TABLE IF NOT EXISTS daily_stats (
  day TEXT PRIMARY KEY,
  message_count INTEGER NOT NULL DEFAULT 0
);

-- Owner-managed canned replies, looked up by a short key (e.g. "hours",
-- "pricing") and shown to users via /faq <key>.
CREATE TABLE IF NOT EXISTS canned_replies (
  key TEXT PRIMARY KEY,
  content TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Simple key/value store for owner-customizable bot text (welcome
-- message, help message, etc). Falls back to hardcoded defaults when a
-- key isn't present.
CREATE TABLE IF NOT EXISTS bot_config (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Holds the 3 candidate word IDs most recently offered to a user via
-- /newid, so a follow-up "/newid 2" can resolve which word was meant.
-- Entries older than 10 minutes are treated as expired by the app.
CREATE TABLE IF NOT EXISTS pending_id_changes (
  telegram_id INTEGER PRIMARY KEY,
  candidate_1 TEXT NOT NULL,
  candidate_2 TEXT NOT NULL,
  candidate_3 TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
