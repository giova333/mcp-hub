import type { Integration, IntegrationContext } from "../../types";
import { errorMessage, formatLocal, formatLocalDate, nowSec, parseDateInput } from "../../util";
import { MonoRateLimitedError, type MonoRate, type MonoStatementItem } from "./api";
import { currencyCodeOf, currencyName, mccCategory, toUnits } from "./codes";
import {
  api, callIfAllowed, getClientInfo, saveClientInfo, secondsUntilCallAllowed, syncRows, toCached, upsertItems,
  type CachedClientInfo,
} from "./store";
import { historyDays, syncStep, webhookUrl } from "./sync";

const DAY = 86_400;

interface TxRow {
  id: string;
  account_id: string;
  time: number;
  description: string | null;
  mcc: number | null;
  hold: number;
  amount: number;
  operation_amount: number | null;
  currency_code: number | null;
  cashback_amount: number | null;
  balance: number | null;
  comment: string | null;
  counter_name: string | null;
}

// ---------- accounts ----------

interface AccountView {
  id: string;
  kind: "account" | "jar";
  label: string;
  currency: string;
  currencyCode: number;
}

function accountViews(info: CachedClientInfo | undefined): AccountView[] {
  if (!info) return [];
  const accounts = info.accounts.map((a) => {
    const pan = a.maskedPan?.[0];
    const last4 = pan ? ` *${pan.slice(-4)}` : "";
    return {
      id: a.id, kind: "account" as const, currencyCode: a.currencyCode,
      currency: currencyName(a.currencyCode),
      label: `${a.type} ${currencyName(a.currencyCode)}${last4}`,
    };
  });
  const jars = info.jars.map((j) => ({
    id: j.id, kind: "jar" as const, currencyCode: j.currencyCode,
    currency: currencyName(j.currencyCode), label: `jar "${j.title}"`,
  }));
  return [...accounts, ...jars];
}

/** Turns the user's words for an account (id, last 4 digits, currency, card type, jar name) into ids. */
function resolveAccounts(info: CachedClientInfo | undefined, query: string | undefined): string[] | undefined {
  if (!query) return undefined;
  const q = query.trim().toLowerCase();
  const views = accountViews(info);
  const byId = views.filter((v) => v.id.toLowerCase() === q);
  if (byId.length) return byId.map((v) => v.id);
  const matches = new Set<string>();
  for (const a of info?.accounts ?? []) {
    if (a.maskedPan?.some((p) => p.endsWith(q))) matches.add(a.id);
    if (a.type.toLowerCase() === q) matches.add(a.id);
    if (a.iban?.toLowerCase().endsWith(q)) matches.add(a.id);
  }
  const code = currencyCodeOf(q);
  if (code !== undefined) for (const a of info?.accounts ?? []) if (a.currencyCode === code) matches.add(a.id);
  for (const j of info?.jars ?? []) if (j.title.toLowerCase().includes(q)) matches.add(j.id);
  if (!matches.size) {
    throw new Error(`No account matches "${query}". Known: ${views.map((v) => `${v.label} (${v.id})`).join("; ") || "none yet"}.`);
  }
  return [...matches];
}

async function ensureClientInfo(ctx: IntegrationContext): Promise<CachedClientInfo | undefined> {
  const info = await getClientInfo(ctx);
  if (info) return info;
  const fresh = await callIfAllowed(ctx, (a) => a.clientInfo());
  if (!fresh) return undefined;
  const cached = toCached(fresh);
  await saveClientInfo(ctx, cached);
  return cached;
}

async function accountsTool(args: Record<string, unknown>, ctx: IntegrationContext) {
  let info = await getClientInfo(ctx);
  let note: string | undefined;
  if (!info || args.refresh === true) {
    const wait = await secondsUntilCallAllowed(ctx);
    if (wait === 0) {
      const fresh = await callIfAllowed(ctx, (a) => a.clientInfo());
      if (fresh) {
        info = toCached(fresh);
        await saveClientInfo(ctx, info);
      }
    } else {
      note = `monobank allows one request per minute; live data can be read again in ${wait} s. Showing saved data.`;
    }
  }
  if (!info) return { note: note ?? "No data from monobank yet." };
  return {
    as_of: formatLocal(info.fetchedAt, ctx.timezone),
    timezone: ctx.timezone,
    note,
    accounts: info.accounts.map((a) => ({
      id: a.id,
      type: a.type,
      currency: currencyName(a.currencyCode),
      balance: toUnits(a.balance),
      credit_limit: toUnits(a.creditLimit),
      own_funds: toUnits(a.balance - (a.creditLimit ?? 0)),
      card: a.maskedPan?.[0],
      iban: a.iban,
      cashback_type: a.cashbackType,
    })),
    jars: info.jars.map((j) => ({
      id: j.id,
      title: j.title,
      description: j.description || undefined,
      currency: currencyName(j.currencyCode),
      balance: toUnits(j.balance),
      goal: toUnits(j.goal ?? null),
    })),
  };
}

// ---------- transactions ----------

function likePattern(text: string): string {
  return `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

interface Filter {
  from: number;
  to: number;
  accountIds?: string[];
  kind: "all" | "expense" | "income";
  search?: string;
  includeHolds: boolean;
}

function buildWhere(f: Filter): { sql: string; binds: unknown[] } {
  const parts = ["time >= ?", "time <= ?"];
  const binds: unknown[] = [f.from, f.to];
  if (f.accountIds?.length) {
    parts.push(`account_id IN (${f.accountIds.map(() => "?").join(",")})`);
    binds.push(...f.accountIds);
  }
  if (f.kind === "expense") parts.push("amount < 0");
  if (f.kind === "income") parts.push("amount > 0");
  if (!f.includeHolds) parts.push("hold = 0");
  if (f.search) {
    parts.push("search_text LIKE ? ESCAPE '\\'");
    binds.push(likePattern(f.search.toLowerCase()));
  }
  return { sql: parts.join(" AND "), binds };
}

function readFilter(args: Record<string, unknown>, ctx: IntegrationContext, info: CachedClientInfo | undefined, defaultDays: number): Filter {
  const now = nowSec();
  const to = typeof args.to === "string" ? parseDateInput(args.to, ctx.timezone, true) : now;
  const from = typeof args.from === "string" ? parseDateInput(args.from, ctx.timezone) : to - defaultDays * DAY;
  if (from > to) throw new Error(`"from" is after "to".`);
  return {
    from,
    to,
    accountIds: resolveAccounts(info, typeof args.account === "string" ? args.account : undefined),
    kind: (args.kind as Filter["kind"]) ?? "all",
    search: typeof args.search === "string" && args.search.trim() ? args.search.trim() : undefined,
    includeHolds: args.include_holds !== false,
  };
}

/** Says which part of the asked range isn't in the local copy yet. */
async function coverageNotes(ctx: IntegrationContext, f: Filter, views: AccountView[]): Promise<string[]> {
  const rows = await syncRows(ctx);
  const wanted = f.accountIds ? rows.filter((r) => f.accountIds!.includes(r.account_id)) : rows;
  const label = (id: string) => views.find((v) => v.id === id)?.label ?? id;
  const notes: string[] = [];
  if (!rows.length) notes.push("History hasn't been loaded yet; the server loads it in the background each minute.");
  for (const r of wanted) {
    if (r.covered_from == null || r.covered_to == null) {
      notes.push(`${label(r.account_id)}: not loaded yet.`);
      continue;
    }
    if (f.from < r.covered_from && !r.backfill_done) {
      notes.push(`${label(r.account_id)}: loaded only from ${formatLocalDate(r.covered_from, ctx.timezone)}; older history is still loading.`);
    }
    if (f.to > r.covered_to + 15 * 60) {
      notes.push(`${label(r.account_id)}: last synced ${formatLocal(r.covered_to, ctx.timezone)}${webhookUrl(ctx) ? " (new operations also arrive by webhook)" : ""}.`);
    }
  }
  return notes;
}

/** For a short range on one account that isn't loaded yet, read it live if the minute allows. */
async function maybeFetchLive(ctx: IntegrationContext, f: Filter): Promise<string | undefined> {
  if (f.accountIds?.length !== 1 || f.to - f.from > 31 * DAY) return undefined;
  const id = f.accountIds[0]!;
  const row = (await syncRows(ctx)).find((r) => r.account_id === id);
  const covered = row && row.covered_from != null && row.covered_to != null &&
    row.covered_from <= f.from && row.covered_to >= Math.min(f.to, nowSec() - 15 * 60);
  if (covered) return undefined;
  try {
    const items = await callIfAllowed(ctx, (a) => a.statement(id, f.from, Math.min(f.to, nowSec())));
    if (!items) return undefined;
    await upsertItems(ctx, id, items as MonoStatementItem[]);
    return "Read this range live from monobank.";
  } catch (e) {
    return `Live read failed: ${errorMessage(e)}`;
  }
}

function txView(r: TxRow, views: AccountView[], tz: string) {
  const acc = views.find((v) => v.id === r.account_id);
  const accCur = acc?.currencyCode;
  const opDiffers = r.currency_code != null && accCur != null && r.currency_code !== accCur;
  return {
    id: r.id,
    time: formatLocal(r.time, tz),
    account: acc?.label ?? r.account_id,
    description: r.description ?? "",
    counterparty: r.counter_name ?? undefined,
    comment: r.comment ?? undefined,
    category: mccCategory(r.mcc),
    mcc: r.mcc ?? undefined,
    amount: toUnits(r.amount),
    currency: acc?.currency ?? "?",
    original_amount: opDiffers ? toUnits(r.operation_amount) : undefined,
    original_currency: opDiffers ? currencyName(r.currency_code) : undefined,
    cashback: r.cashback_amount ? toUnits(r.cashback_amount) : undefined,
    balance_after: toUnits(r.balance),
    pending: r.hold ? true : undefined,
  };
}

async function transactionsTool(args: Record<string, unknown>, ctx: IntegrationContext) {
  const info = await getClientInfo(ctx);
  const views = accountViews(info);
  const f = readFilter(args, ctx, info, 30);
  const limit = Math.min(Math.max(Number(args.limit ?? 100), 1), 1000);
  const live = await maybeFetchLive(ctx, f);
  const where = buildWhere(f);
  const total = await ctx.db
    .prepare(`SELECT COUNT(*) AS n FROM monobank_transactions WHERE ${where.sql}`)
    .bind(...where.binds)
    .first<{ n: number }>();
  const { results } = await ctx.db
    .prepare(`SELECT * FROM monobank_transactions WHERE ${where.sql} ORDER BY time DESC LIMIT ?`)
    .bind(...where.binds, limit)
    .all<TxRow>();
  const notes = await coverageNotes(ctx, f, views);
  if (live) notes.unshift(live);
  if ((total?.n ?? 0) > results.length) notes.push(`Showing the newest ${results.length} of ${total?.n}. Narrow the dates or raise "limit".`);
  return {
    period: { from: formatLocal(f.from, ctx.timezone), to: formatLocal(f.to, ctx.timezone), timezone: ctx.timezone },
    total_matching: total?.n ?? 0,
    notes: notes.length ? notes : undefined,
    transactions: results.map((r) => txView(r, views, ctx.timezone)),
  };
}

// ---------- summary ----------

async function summaryTool(args: Record<string, unknown>, ctx: IntegrationContext) {
  const info = await getClientInfo(ctx);
  const views = accountViews(info);
  const f = readFilter({ kind: "expense", ...args }, ctx, info, 30);
  const groupBy = (args.group_by as string) ?? "category";
  const top = Math.min(Math.max(Number(args.top ?? 15), 1), 100);
  const excludeTransfers = args.exclude_transfers === true;
  const where = buildWhere(f);
  const { results } = await ctx.db
    .prepare(`SELECT account_id, time, description, mcc, amount, counter_name FROM monobank_transactions WHERE ${where.sql}`)
    .bind(...where.binds)
    .all<Pick<TxRow, "account_id" | "time" | "description" | "mcc" | "amount" | "counter_name">>();

  type Bucket = { total: number; count: number };
  const byCurrency = new Map<string, { income: number; expense: number; count: number; groups: Map<string, Bucket> }>();
  for (const r of results) {
    const category = mccCategory(r.mcc);
    if (excludeTransfers && category === "transfers & top-ups") continue;
    const cur = views.find((v) => v.id === r.account_id)?.currency ?? "?";
    let c = byCurrency.get(cur);
    if (!c) byCurrency.set(cur, (c = { income: 0, expense: 0, count: 0, groups: new Map() }));
    c.count++;
    if (r.amount < 0) c.expense += -r.amount;
    else c.income += r.amount;
    const key =
      groupBy === "merchant" ? (r.counter_name || r.description || "(no description)").trim()
      : groupBy === "day" ? formatLocalDate(r.time, ctx.timezone)
      : groupBy === "month" ? formatLocalDate(r.time, ctx.timezone).slice(0, 7)
      : category;
    const b = c.groups.get(key) ?? { total: 0, count: 0 };
    b.total += r.amount;
    b.count++;
    c.groups.set(key, b);
  }

  const chronological = groupBy === "day" || groupBy === "month";
  return {
    period: { from: formatLocal(f.from, ctx.timezone), to: formatLocal(f.to, ctx.timezone), timezone: ctx.timezone },
    kind: f.kind,
    group_by: groupBy,
    notes: (await coverageNotes(ctx, f, views)).concat(
      "Totals are in each account's own currency. Transfers between your own accounts and jars count as spending unless exclude_transfers is true.",
    ),
    by_currency: [...byCurrency.entries()].map(([currency, c]) => {
      const groups = [...c.groups.entries()].map(([key, b]) => ({ key, total: toUnits(b.total), count: b.count }));
      groups.sort(chronological ? (a, b) => a.key.localeCompare(b.key) : (a, b) => Math.abs(b.total!) - Math.abs(a.total!));
      return {
        currency,
        operations: c.count,
        spent: toUnits(c.expense),
        received: toUnits(c.income),
        groups: chronological ? groups : groups.slice(0, top),
        other_groups: chronological ? undefined : Math.max(0, groups.length - top) || undefined,
      };
    }),
  };
}

// ---------- status & rates ----------

async function statusTool(_args: Record<string, unknown>, ctx: IntegrationContext) {
  const info = await getClientInfo(ctx);
  const views = accountViews(info);
  const rows = await syncRows(ctx);
  const tz = ctx.timezone;
  const hook = webhookUrl(ctx);
  const lastHook = await ctx.state.get<number>("webhook_last_at");
  const counts = await ctx.db
    .prepare("SELECT account_id, COUNT(*) AS n FROM monobank_transactions GROUP BY account_id")
    .all<{ account_id: string; n: number }>();
  return {
    history_target_days: historyDays(ctx),
    accounts_as_of: info ? formatLocal(info.fetchedAt, tz) : null,
    webhook: {
      configured: Boolean(hook),
      registered_with_bank: Boolean(hook && info?.webHookUrl === hook),
      last_event: lastHook ? formatLocal(lastHook, tz) : null,
      error: (await ctx.state.get<{ message: string }>("webhook_error"))?.message,
      hint: hook ? undefined : "Set WEBHOOK_SECRET (and PUBLIC_URL, or connect Claude once) so new operations arrive instantly.",
    },
    next_call_in_seconds: await secondsUntilCallAllowed(ctx),
    last_cron_error: await ctx.state.get("last_cron_error"),
    accounts: rows.map((r) => ({
      account: views.find((v) => v.id === r.account_id)?.label ?? r.account_id,
      id: r.account_id,
      transactions_saved: counts.results.find((c) => c.account_id === r.account_id)?.n ?? 0,
      loaded_from: r.covered_from != null ? formatLocalDate(r.covered_from, tz) : null,
      loaded_to: r.covered_to != null ? formatLocal(r.covered_to, tz) : null,
      history_complete: Boolean(r.backfill_done),
      last_error: r.last_error ?? undefined,
    })),
  };
}

interface CachedRates {
  fetchedAt: number;
  rates: MonoRate[];
}

async function ratesTool(args: Record<string, unknown>, ctx: IntegrationContext) {
  let cached = await ctx.state.get<CachedRates>("rates");
  let note: string | undefined;
  if (!cached || nowSec() - cached.fetchedAt > 300) {
    try {
      cached = { fetchedAt: nowSec(), rates: await api(ctx).currencyRates() };
      await ctx.state.set("rates", cached);
    } catch (e) {
      if (!(e instanceof MonoRateLimitedError) || !cached) throw e;
      note = "monobank limits how often rates can be read; showing the last saved rates.";
    }
  }
  const wanted = Array.isArray(args.currencies) && args.currencies.length
    ? (args.currencies as string[]).map((c) => currencyCodeOf(String(c))).filter((c): c is number => c !== undefined)
    : [840, 978, 985, 826];
  return {
    as_of: formatLocal(cached.fetchedAt, ctx.timezone),
    note,
    rates: cached.rates
      .filter((r) => r.currencyCodeB === 980 && wanted.includes(r.currencyCodeA))
      .map((r) => ({
        pair: `${currencyName(r.currencyCodeA)}/UAH`,
        buy: r.rateBuy,
        sell: r.rateSell,
        cross: r.rateCross,
        updated: formatLocal(r.date, ctx.timezone),
      })),
  };
}

// ---------- webhook & cron ----------

async function webhook(request: Request, ctx: IntegrationContext): Promise<Response> {
  // monobank checks the URL with a GET when it is registered.
  if (request.method === "GET") return new Response("ok");
  if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 });
  let body: { type?: string; data?: { account?: string; statementItem?: MonoStatementItem } };
  try {
    body = await request.json();
  } catch {
    return new Response("bad json", { status: 400 });
  }
  const account = body.data?.account;
  const item = body.data?.statementItem;
  if (body.type === "StatementItem" && account && item?.id) {
    await upsertItems(ctx, account, [item]);
    await ctx.state.set("webhook_last_at", nowSec());
    const info = await getClientInfo(ctx);
    if (info && item.balance != null) {
      const acc = info.accounts.find((a) => a.id === account);
      const jar = info.jars.find((j) => j.id === account);
      if (acc) acc.balance = item.balance;
      if (jar) jar.balance = item.balance;
      if (acc || jar) await ctx.state.set("client_info", info);
    }
  }
  return new Response("ok");
}

async function scheduled(ctx: IntegrationContext): Promise<void> {
  const result = await syncStep(ctx);
  await ctx.state.set("last_cron", { at: nowSec(), result });
}

// ---------- definition ----------

const dateHelp = "Date as YYYY-MM-DD (local day in the server's time zone) or ISO date-time.";
const accountHelp =
  "Optional. Which account: its id, last 4 card digits, currency (UAH, USD, EUR), card type (black, white, fop), or part of a jar name. All accounts when omitted.";

export const monobank: Integration = {
  id: "monobank",
  title: "monobank",
  summary:
    "Ukrainian bank monobank: accounts, jars, balances, statements, spending summaries and currency rates. Amounts are in currency units; negative is spending.",
  isConfigured: (env) => Boolean(env.MONOBANK_TOKEN),
  webhook,
  scheduled,
  tools: [
    {
      name: "accounts",
      title: "monobank accounts and jars",
      description:
        "Lists monobank accounts (cards) and jars with balances, credit limits and own funds. Set refresh=true for live balances (monobank allows one live read per minute).",
      inputSchema: {
        type: "object",
        properties: { refresh: { type: "boolean", description: "Read live from monobank instead of saved data." } },
        additionalProperties: false,
      },
      readOnly: true,
      run: accountsTool,
    },
    {
      name: "transactions",
      title: "monobank transactions",
      description:
        "Lists transactions newest first, with date, account, description, counterparty, comment, category, amount (negative is spending), cashback and balance after. Defaults to the last 30 days, all accounts.",
      inputSchema: {
        type: "object",
        properties: {
          from: { type: "string", description: `Start. ${dateHelp} Defaults to 30 days before "to".` },
          to: { type: "string", description: `End, inclusive. ${dateHelp} Defaults to now.` },
          account: { type: "string", description: accountHelp },
          kind: { type: "string", enum: ["all", "expense", "income"], description: "Default all." },
          search: { type: "string", description: "Text to find in description, comment or counterparty." },
          include_holds: { type: "boolean", description: "Include pending (held) operations. Default true." },
          limit: { type: "integer", description: "Max items, 1 to 1000. Default 100." },
        },
        additionalProperties: false,
      },
      readOnly: true,
      run: transactionsTool,
    },
    {
      name: "spending_summary",
      title: "monobank spending summary",
      description:
        "Totals for a period grouped by category (from MCC), merchant, day or month, per account currency. Defaults to spending over the last 30 days.",
      inputSchema: {
        type: "object",
        properties: {
          from: { type: "string", description: `Start. ${dateHelp}` },
          to: { type: "string", description: `End, inclusive. ${dateHelp}` },
          account: { type: "string", description: accountHelp },
          kind: { type: "string", enum: ["expense", "income", "all"], description: "Default expense." },
          group_by: { type: "string", enum: ["category", "merchant", "day", "month"], description: "Default category." },
          top: { type: "integer", description: "Groups to return for category or merchant, 1 to 100. Default 15." },
          exclude_transfers: { type: "boolean", description: "Leave out transfers and top-ups (MCC 4829 and similar). Default false." },
          search: { type: "string", description: "Only operations whose description, comment or counterparty contains this text." },
        },
        additionalProperties: false,
      },
      readOnly: true,
      run: summaryTool,
    },
    {
      name: "sync_status",
      title: "monobank sync status",
      description:
        "Shows how much history the server has loaded for each account, whether the webhook is working, and recent errors. Use it when data looks incomplete.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      readOnly: true,
      run: statusTool,
    },
    {
      name: "currency_rates",
      title: "monobank currency rates",
      description: "monobank's current buy and sell rates against UAH. Public data, no account access.",
      inputSchema: {
        type: "object",
        properties: {
          currencies: { type: "array", items: { type: "string" }, description: "Codes like USD, EUR, PLN. Default USD, EUR, PLN, GBP." },
        },
        additionalProperties: false,
      },
      readOnly: true,
      run: ratesTool,
    },
  ],
};

// Re-exported for tests.
export { ensureClientInfo, resolveAccounts };
