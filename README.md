# Anonymous Telegram Inbox Bot — Cloudflare Workers version

Same bot as the Go version, rewritten to run on Cloudflare Workers:
TypeScript, Telegram **webhooks** (Workers can't long-poll — there's no
persistent process), and **D1** (Cloudflare's serverless SQLite) instead
of a local database file.

Every sender gets a permanent `adjective-noun` ID (e.g. `brave-tiger`),
appended directly onto each relayed message so you can see who it's from
without an extra message cluttering the chat. You reply by replying to
their relayed message in your chat with the bot — your reply gets
threaded back to their original message too. All message types are
relayed, including albums (multiple photos/videos sent together).

## Commands

**Regular users:** `/start`, `/id`, `/help`

**Owner only** (must match `OWNER_ID`):
- Reply to any relayed message to send your answer back to that user
- `/block <word-id>` — block a user (or reply to their message with `/block`)
- `/unblock <word-id>` — unblock a user (or reply with `/unblock`)
- `/stats` — show total and blocked user counts

## 1. Prerequisites

- Node.js 18+
- A Cloudflare account (the free tier is enough for this)
- `npm install -g wrangler` (or just use `npx wrangler ...` everywhere below)

## 2. Create your bot

1. Message [@BotFather](https://t.me/BotFather), run `/newbot`, follow the prompts, and copy the token — this is `TELEGRAM_BOT_TOKEN`.
2. Message [@userinfobot](https://t.me/userinfobot) to get your own numeric Telegram user ID — this is `OWNER_ID`.
3. Open a chat with your new bot and send it `/start` yourself once deployed — Telegram only lets a bot message a user after that user has messaged it first, and that includes you as the owner.

## 3. Install dependencies

```bash
npm install
```

## 4. Create the D1 database

```bash
wrangler login
wrangler d1 create anon-telegram-bot-db
```

This prints a `database_id` — paste it into `wrangler.toml` under
`[[d1_databases]]`. Also set `OWNER_ID` in the `[vars]` block (or remove
it from `wrangler.toml` and run `wrangler secret put OWNER_ID` instead if
you'd rather not commit it).

Apply the schema:

```bash
npm run db:migrate:remote
# for local `wrangler dev` testing, also run:
npm run db:migrate:local
```

## 5. Set secrets

```bash
wrangler secret put TELEGRAM_BOT_TOKEN
# paste the token from BotFather when prompted

wrangler secret put WEBHOOK_SECRET
# paste any long random string, e.g. generate one with: openssl rand -hex 32
```

`WEBHOOK_SECRET` is used to verify that incoming webhook requests really
come from Telegram (it's sent back on every request as a header and
checked before any update is processed).

## 6. Deploy

```bash
npm run deploy
```

Wrangler prints your Worker's URL, e.g.
`https://anon-telegram-bot.<your-subdomain>.workers.dev`.

## 7. Register the webhook with Telegram

Easiest way — visit this URL once in a browser (replace both placeholders):

```
https://anon-telegram-bot.<your-subdomain>.workers.dev/setup?secret=<WEBHOOK_SECRET>
```

This calls Telegram's `setWebhook` for you, pointing it at
`.../webhook` on your Worker. You should see a JSON response with
`"ok":true`.

Equivalent manual curl, if you'd rather do it directly:

```bash
curl "https://api.telegram.org/bot<TELEGRAM_BOT_TOKEN>/setWebhook" \
  -d "url=https://anon-telegram-bot.<your-subdomain>.workers.dev/webhook" \
  -d "secret_token=<WEBHOOK_SECRET>"
```

That's it — message your bot from any Telegram account and it'll relay
to you; reply to a relayed message to answer.

## Local development

```bash
cp .dev.vars.example .dev.vars   # fill in real values
npm run dev
```

`wrangler dev` runs the Worker locally, but Telegram needs a public HTTPS
URL to deliver webhooks to — a local server alone won't receive updates.
For real end-to-end testing, either deploy to a staging Worker (`npm run
deploy`) or tunnel your local server (e.g. with `cloudflared tunnel` or
`ngrok`) and point `/setup` at the tunnel URL temporarily.

`npm run typecheck` runs `tsc --noEmit` to catch type errors without deploying.

## How it works

- Each new sender gets a permanent `adjective-noun` ID stored against
  their Telegram user ID in D1. The ID never changes for that user.
- Telegram POSTs every update to your Worker's `/webhook` endpoint
  (instead of the Worker polling Telegram, which isn't possible without a
  persistent process).
- When a user messages you, the bot relays the message and appends
  `✉️ their-word-id` directly onto it — into the text for plain text
  messages, or into the caption for photos/videos/documents/audio/voice —
  so it arrives as a single message. A few message types carry no text at
  all in Telegram (stickers, video notes, locations, polls, contacts,
  dice); for those only, a short separate header is sent first since
  there's nowhere else to attach the sender's ID.
- Replying to a relayed message threads your reply back to that user's
  original message, and vice versa.
- **Albums** (multiple photos/videos sent together): Telegram delivers
  each item as a separate update with no signal for when the album ends.
  The bot buffers items as they arrive and waits ~1.5s after the last one
  before relaying the whole album at once via `sendMediaGroup`. This
  means there's a small delay before an album shows up, and if you reply
  to a user while sending an album, that reply-threading relies on
  Telegram tagging every item of the album with the same reply target
  (true in normal client behavior, but not officially guaranteed).
- Blocking sets a flag on that user's D1 record; blocked users get a
  one-time notice and further messages are dropped.

## Notes & possible enhancements

- Only one owner is supported; multi-admin would need a small schema/config change.
- No rate limiting — add some if abuse becomes an issue.
- D1 is eventually-consistent across regions in rare edge cases, but for a personal-scale bot like this it's a non-issue.
- Album buffering uses a debounce window (1.5s) rather than a definitive
  "end of album" signal, since Telegram doesn't provide one. This is
  reliable in normal use but is, in principle, a heuristic — extremely
  slow networks could in theory split one album into two relayed groups.
- If you migrated from an earlier version of this bot, re-run
  `npm run db:migrate:remote` (and `:local` for dev) after pulling these
  changes — a new `media_group_buffer` table is required for album support.
