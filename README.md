# mcp-hub: your own connector server for Claude

One Cloudflare Worker that you add to Claude as a custom connector. It holds several integrations. monobank is the first one; a new integration is a folder in `src/integrations/`.

- Claude sees the tools of every enabled integration through one address: `https://<your-worker>.workers.dev/mcp`.
- Connecting is protected by OAuth and your owner password. Without it nobody can read the data.
- The monobank token lives only as a Worker secret. It never goes into the code, a chat or Claude.
- The server only reads. It makes no transfers, payments or changes at the bank; monobank's personal API can't do that anyway.

## What the monobank integration does

| Tool | What it does |
|---|---|
| `monobank_accounts` | Cards, accounts and jars with balances |
| `monobank_transactions` | Transactions for a period, with text search and filters by card and type |
| `monobank_spending_summary` | Spending by category, merchant, day or month |
| `monobank_sync_status` | How much history is loaded and when it last updated |
| `monobank_currency_rates` | monobank exchange rates |

How it works:
- monobank allows one personal API call per minute. So a cron job (every minute) loads history into D1 a little at a time: the last few days first, then back to `MONOBANK_HISTORY_DAYS` (365 by default). A full year shows up in about 15 to 30 minutes, depending on the number of cards.
- New transactions arrive right away through the monobank webhook. If the webhook isn't working, the server catches up on its own every 15 minutes.
- Claude answers from the database, so answers are fast and don't hit the bank's limit.

## Setup (once, about 15 minutes)

You need Node.js 20+ and a free Cloudflare account.

1. Install dependencies and sign in to Cloudflare:
   ```bash
   npm install
   npx wrangler login
   ```
2. Create the storage:
   ```bash
   npx wrangler kv namespace create OAUTH_KV
   npx wrangler d1 create mcp-hub
   ```
   Paste the printed `id` and `database_id` into `wrangler.jsonc` in place of `PASTE_KV_ID_HERE` and `PASTE_D1_ID_HERE`.
3. Create the tables:
   ```bash
   npm run db:migrate
   ```
4. Set the secrets. Each command prompts for the value; type it only in your terminal:
   ```bash
   npx wrangler secret put OWNER_PASSWORD   # the password you'll use to approve the connector
   npx wrangler secret put WEBHOOK_SECRET   # any long random string
   npx wrangler secret put MONOBANK_TOKEN   # token from https://api.monobank.ua/
   ```
   One way to get a random string for `WEBHOOK_SECRET`: `openssl rand -hex 24`.
5. Deploy:
   ```bash
   npm run deploy
   ```
   Wrangler prints an address like `https://mcp-hub.<your-account>.workers.dev`.
6. Recommended: add `"PUBLIC_URL": "https://mcp-hub.<your-account>.workers.dev"` to `vars` in `wrangler.jsonc` and run `npm run deploy` again. Without it the server learns its address when Claude first connects, and the monobank webhook turns on only after that.
7. Connect it in Claude: claude.ai → Customize → Connectors → Add custom connector. Address: `https://mcp-hub.<your-account>.workers.dev/mcp`. The server's sign-in page opens: enter `OWNER_PASSWORD` and press Allow.

The connector is then available in every Claude chat.

To check: ask Claude "show monobank sync status". The `monobank_sync_status` tool shows how much history is loaded.

## Security

- The owner password is compared in constant time. After 10 wrong attempts in an hour, sign-in is blocked until the hour ends.
- The sign-in page shows the client's name and the address access will be sent to. If you didn't start connecting yourself, press Deny.
- Access tokens last 1 hour, refresh tokens 90 days. To revoke all access, delete the keys in `OAUTH_KV` (`npx wrangler kv key list --binding OAUTH_KV`).
- The webhook address contains `WEBHOOK_SECRET`; a wrong secret gets 404.
- If the monobank token leaks, revoke it at https://api.monobank.ua/, create a new one and run `npx wrangler secret put MONOBANK_TOKEN` again.
- Worker logs contain only background sync errors.

## Adding an integration

Example: a `silpo` integration.

1. Create `src/integrations/silpo/index.ts` that exports an `Integration` (the type is in `src/types.ts`):
   ```ts
   import type { Integration } from "../../types";

   export const silpo: Integration = {
     id: "silpo",                       // becomes the tool prefix: silpo_...
     title: "Silpo",
     summary: "Silpo receipts and purchases",
     isConfigured: (env) => Boolean(env.SILPO_TOKEN),
     tools: [
       {
         name: "receipts",
         title: "Receipts",
         description: "List receipts for a period",
         readOnly: true,
         inputSchema: { type: "object", properties: { from: { type: "string" } } },
         run: async (args, ctx) => {
           // ctx.db is D1, ctx.state is this integration's key/value store, ctx.timezone
           // return a string or an object; an object goes to Claude as JSON
           return { receipts: [] };
         },
       },
     ],
     // optional:
     // scheduled: async (ctx) => { ... }      // background sync, every minute
     // webhook: async (request, ctx) => ...    // served at /hooks/silpo/<WEBHOOK_SECRET>
   };
   ```
2. Register it in `src/integrations/registry.ts` by adding it to `ALL_INTEGRATIONS`.
3. If it needs tables, add a migration `migrations/0003_silpo.sql` and run `npm run db:migrate`.
4. Add its secret to `Env` in `src/types.ts` and set it: `npx wrangler secret put SILPO_TOKEN`.
5. `npm run deploy`. No need to reconnect in Claude: the new tools appear on their own (sometimes after reopening the chat).

An integration whose secret isn't set is simply hidden. To turn integrations off temporarily, set `"ENABLED_INTEGRATIONS": "monobank"` in `vars` (comma-separated list).

## Layout

```
src/index.ts                   entry: OAuth, /mcp, webhooks, cron
src/mcp.ts                     MCP server (Streamable HTTP, stateless)
src/consent.ts                 owner sign-in page
src/integrations/registry.ts   list of integrations
src/integrations/monobank/     API client, sync, storage, tools
migrations/                    D1 tables
```

## Local development

```bash
cp .dev.vars.example .dev.vars   # fill in your own values
npm run db:migrate:local
npm run dev                      # http://127.0.0.1:8787
npm run typecheck
```
