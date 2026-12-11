# mcp-hub

Personal MCP connectors for Claude, hosted on one Cloudflare Worker. Each integration is its own connector with its own URL:

| Connector | URL |
|---|---|
| monobank | `https://<worker>.workers.dev/mcp/monobank` |
| WHOOP | `https://<worker>.workers.dev/mcp/whoop` |
| Telegram | `https://<worker>.workers.dev/mcp/telegram` |

- Each connector is a separate MCP server and OAuth resource. You add each one to Claude on its own and can turn it on or off on its own. A token issued for one connector doesn't work on another.
- Connecting needs your owner password.
- All tools are read-only except `telegram_send_message`. API keys live only as Worker secrets; the WHOOP tokens and the Telegram session live in the hub's own storage.
- A connector appears only when its secrets are set.

## Tools

**monobank** (personal API, synced into D1)

| Tool | What it does |
|---|---|
| `monobank_accounts` | Cards, accounts and jars with balances |
| `monobank_transactions` | Transactions for a period, with search and filters |
| `monobank_spending_summary` | Spending by category, merchant, day or month |
| `monobank_sync_status` | How much history is loaded |
| `monobank_currency_rates` | monobank exchange rates |

monobank allows one request a minute, so a cron job loads history in the background, newest first, back to `MONOBANK_HISTORY_DAYS` (365 by default). A year takes about 15 to 30 minutes. New transactions arrive through the monobank webhook.

**WHOOP** (official Developer API v2, read live)

| Tool | What it does |
|---|---|
| `whoop_daily_summary` | Per day: recovery, HRV, resting heart rate, sleep, strain, calories, workouts |
| `whoop_recovery` | Recovery scores |
| `whoop_sleep` | Sleep stages, performance, efficiency |
| `whoop_cycles` | Daily strain, calories and heart rate |
| `whoop_workouts` | Workouts with strain, heart rate and zones |
| `whoop_profile` | Profile and body measurements |
| `whoop_status` | Link status and recent errors |

WHOOP tokens are stored in D1, encrypted with a key derived from `WHOOP_CLIENT_SECRET`, and refreshed automatically.

**Telegram** (your own account over MTProto, read live)

| Tool | What it does |
|---|---|
| `telegram_list_chats` | Chats with unread counts and the last message; filter by unread, name or archive |
| `telegram_read_messages` | Recent messages in a chat, oldest first, with paging; can mark them as read |
| `telegram_search_messages` | Search all chats or one chat, with optional dates |
| `telegram_send_message` | Send a message, or a reply to a message, as you |
| `telegram_status` | Which account is connected |

A chat can be named by title, `@username`, `t.me` link, id or "me" for Saved Messages. Telegram traffic runs in one Durable Object (free plan, SQLite-backed), which keeps one connection to Telegram open while in use, caches chat access hashes and keeps the session made on the login page.

## Deploy

GitHub Actions deploys on every push to `main`: it runs the tests, applies D1 migrations, deploys the Worker and sets its secrets. To run it by hand: Actions → Test and deploy → Run workflow.

### One-time setup

1. Create the storage once (or use existing ones):
   ```bash
   npx wrangler kv namespace create OAUTH_KV
   npx wrangler d1 create mcp-hub
   ```
2. Create a Cloudflare API token: dashboard → Account API tokens → Create Token → template **Edit Cloudflare Workers**, add **Account → D1 → Edit**, and limit it to your account.
3. In GitHub: Settings → Secrets and variables → Actions. Add:

   | Variables | Value |
   |---|---|
   | `KV_NAMESPACE_ID` | ID of the `OAUTH_KV` namespace |
   | `D1_DATABASE_ID` | ID of the `mcp-hub` database |
   | `PUBLIC_URL` (recommended) | `https://mcp-hub.<account>.workers.dev` |

   | Secrets | Value |
   |---|---|
   | `CLOUDFLARE_API_TOKEN` | the token from step 2 |
   | `CLOUDFLARE_ACCOUNT_ID` | your Cloudflare account ID |
   | `OWNER_PASSWORD` | password you'll enter when connecting |
   | `MONOBANK_TOKEN` | monobank token |
   | `WEBHOOK_SECRET` | any long random string (`openssl rand -hex 24`) |
   | `WHOOP_CLIENT_ID`, `WHOOP_CLIENT_SECRET` | from your WHOOP app |
   | `TELEGRAM_API_ID`, `TELEGRAM_API_HASH` | see Connect Telegram (`TELEGRAM_SESSION` is optional) |

   App secrets that are empty are skipped. A connector appears once its secrets are set.
4. Run the workflow.

### Connect monobank

1. Get a personal token at https://api.monobank.ua/ and save it as `MONOBANK_TOKEN`, with `WEBHOOK_SECRET`. Run the workflow.
2. In Claude: Customize → Connectors → Add custom connector, URL `https://<worker>.workers.dev/mcp/monobank`. Enter the owner password and press Allow.

### Connect WHOOP

1. At https://developer.whoop.com/, create an app:
   - Scopes: `read:recovery`, `read:cycles`, `read:sleep`, `read:workout`, `read:profile`, `read:body_measurement`, and `offline` if listed.
   - Redirect URL: `https://<worker>.workers.dev/integrations/whoop/callback`.
2. Save its Client ID and Secret as `WHOOP_CLIENT_ID` and `WHOOP_CLIENT_SECRET`. Run the workflow.
3. Link your account: open `https://<worker>.workers.dev/integrations/whoop/connect`, enter the owner password and approve on WHOOP's page.
4. In Claude: add a custom connector with URL `https://<worker>.workers.dev/mcp/whoop`.

### Connect Telegram

No computer needed: you sign in on a page the hub serves.

1. At https://my.telegram.org, sign in and open **API development tools**. Create an app (any name, platform "Other") and note its `api_id` and `api_hash`.
2. Save them in GitHub as the secrets `TELEGRAM_API_ID` and `TELEGRAM_API_HASH`, then run the workflow.
3. Open `https://<worker>.workers.dev/integrations/telegram/login` and enter the owner password. Then either:
   - scan the QR code in the Telegram app on your phone: **Settings → Devices → Link Desktop Device**, or
   - choose **Use my phone number instead** and enter the code Telegram sends you.

   If your account has two-step verification, the page asks for that password too.
4. In Claude: add a custom connector with URL `https://<worker>.workers.dev/mcp/telegram`.

> **Warning:** the session the hub keeps gives full access to your Telegram account: reading every chat, sending messages, changing settings. It stays in the Durable Object's storage and is never shown. The codes and the two-step password go only from your browser to your Worker and on to Telegram (the password is checked with SRP, so Telegram never receives it in the clear).

The session shows up in Telegram → Settings → Devices as "mcp-hub". To cut off access, end it there, or press **Unlink the account** on the login page. Linking again replaces the old session.

The login page is behind the owner password and shares its limit of 10 wrong attempts an hour. After the password it works for 15 minutes; entering the password again starts over.

**Alternative: a session string.** `npm run telegram:login` on a computer (Node 22) signs in and makes a session string, and can save it as the `TELEGRAM_SESSION` secret with the GitHub CLI. The hub uses it only while nothing is linked on the login page. Keep that string only in GitHub secrets and don't use it in another app: Telegram may end a session used from two places at once.

### Manual deploy (fallback)

Put the two IDs into `wrangler.jsonc` locally (don't commit them), then:

```bash
npx wrangler login
npm run db:migrate
npx wrangler secret put OWNER_PASSWORD   # and any other app secret
npm run deploy
```

## Security

- The owner password is checked in constant time; 10 wrong attempts lock sign-in for the rest of the hour.
- The sign-in page shows the connector, the app's name and where access goes. Press Deny if you didn't start it.
- Access tokens last 1 hour, refresh tokens 90 days. To revoke everything, delete the keys in `OAUTH_KV`.
- Webhook URLs contain `WEBHOOK_SECRET`; a wrong secret gets 404.
- If a token leaks, revoke it at the provider, update the GitHub secret and run the workflow. For Telegram, end the "mcp-hub" session in Settings → Devices, or press Unlink on the login page.

## Adding an integration

1. Create `src/integrations/<id>/index.ts` exporting an `Integration` (see `src/types.ts`): `id`, `title`, `summary`, `isConfigured(env)`, `tools`, and optionally `scheduled`, `webhook` and `routes`.
2. Add it to `ALL_INTEGRATIONS` in `src/integrations/registry.ts`.
3. Add a migration `migrations/NNNN_<id>.sql` if it needs tables, and its secrets to `Env` and to the secrets list in `.github/workflows/deploy.yml`.
4. Add its secrets to GitHub and push. It's served at `/mcp/<id>` as a new connector.

## Development

```bash
cp .dev.vars.example .dev.vars
npm run db:migrate:local
npm run dev         # http://127.0.0.1:8787
npm run typecheck
npm test            # end-to-end tests against mock APIs
```
