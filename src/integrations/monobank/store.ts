import type { IntegrationContext } from "../../types";
import { nowSec } from "../../util";
import { MonoApi, type MonoAccount, type MonoClientInfo, type MonoJar, type MonoStatementItem } from "./api";

/** What we keep of client-info. The holder's name and client id are not stored. */
export interface CachedClientInfo {
  fetchedAt: number;
  webHookUrl?: string;
  accounts: MonoAccount[];
  jars: MonoJar[];
}

export interface SyncRow {
  account_id: string;
  kind: "account" | "jar";
  currency_code: number | null;
  covered_from: number | null;
  covered_to: number | null;
  backfill_done: number;
  forward_window: number | null;
  last_error: string | null;
  updated_at: number | null;
}

/** monobank lets each token make one personal call per minute; this is our side of that rule. */
export const CALL_INTERVAL_SEC = 61;

export function api(ctx: IntegrationContext): MonoApi {
  if (!ctx.env.MONOBANK_TOKEN) throw new Error("MONOBANK_TOKEN is not set on the server.");
  return new MonoApi(ctx.env.MONOBANK_TOKEN, ctx.env.MONOBANK_API_BASE || undefined);
}

export async function secondsUntilCallAllowed(ctx: IntegrationContext): Promise<number> {
  const last = (await ctx.state.get<number>("last_call_at")) ?? 0;
  return Math.max(0, last + CALL_INTERVAL_SEC - nowSec());
}

/** Runs one personal API call if the per-minute budget allows it; otherwise returns undefined. */
export async function callIfAllowed<T>(ctx: IntegrationContext, fn: (a: MonoApi) => Promise<T>): Promise<T | undefined> {
  if ((await secondsUntilCallAllowed(ctx)) > 0) return undefined;
  await ctx.state.set("last_call_at", nowSec());
  return fn(api(ctx));
}

export function toCached(info: MonoClientInfo): CachedClientInfo {
  return {
    fetchedAt: nowSec(),
    webHookUrl: info.webHookUrl || undefined,
    accounts: info.accounts ?? [],
    jars: info.jars ?? [],
  };
}

export async function saveClientInfo(ctx: IntegrationContext, info: CachedClientInfo): Promise<void> {
  await ctx.state.set("client_info", info);
  const stmts = [
    ...info.accounts.map((a) => ({ id: a.id, kind: "account", cur: a.currencyCode })),
    ...info.jars.map((j) => ({ id: j.id, kind: "jar", cur: j.currencyCode })),
  ].map((r) =>
    ctx.db
      .prepare(
        `INSERT INTO monobank_sync (account_id, kind, currency_code, backfill_done, updated_at)
         VALUES (?1, ?2, ?3, 0, ?4)
         ON CONFLICT(account_id) DO UPDATE SET kind = excluded.kind, currency_code = excluded.currency_code`,
      )
      .bind(r.id, r.kind, r.cur, nowSec()),
  );
  if (stmts.length) await ctx.db.batch(stmts);
}

export function getClientInfo(ctx: IntegrationContext): Promise<CachedClientInfo | undefined> {
  return ctx.state.get<CachedClientInfo>("client_info");
}

export async function syncRows(ctx: IntegrationContext): Promise<SyncRow[]> {
  const { results } = await ctx.db.prepare("SELECT * FROM monobank_sync ORDER BY account_id").all<SyncRow>();
  return results;
}

export async function updateSync(
  ctx: IntegrationContext,
  accountId: string,
  fields: Partial<Omit<SyncRow, "account_id" | "kind">>,
): Promise<void> {
  const keys = Object.keys(fields) as (keyof typeof fields)[];
  if (!keys.length) return;
  const sets = keys.map((k, i) => `${k} = ?${i + 2}`).join(", ");
  await ctx.db
    .prepare(`UPDATE monobank_sync SET ${sets}, updated_at = ?${keys.length + 2} WHERE account_id = ?1`)
    .bind(accountId, ...keys.map((k) => fields[k] ?? null), nowSec())
    .run();
}

export function searchText(t: MonoStatementItem): string {
  return [t.description, t.comment, t.counterName].filter(Boolean).join(" \n ").toLowerCase();
}

export async function upsertItems(ctx: IntegrationContext, accountId: string, items: MonoStatementItem[]): Promise<void> {
  if (!items.length) return;
  const now = nowSec();
  const stmts = items.map((t) =>
    ctx.db
      .prepare(
        `INSERT INTO monobank_transactions
          (id, account_id, time, description, mcc, original_mcc, hold, amount, operation_amount,
           currency_code, commission_rate, cashback_amount, balance, comment, receipt_id,
           counter_edrpou, counter_iban, counter_name, search_text, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20)
         ON CONFLICT(id) DO UPDATE SET
           account_id = excluded.account_id, time = excluded.time, description = excluded.description,
           mcc = excluded.mcc, original_mcc = excluded.original_mcc, hold = excluded.hold,
           amount = excluded.amount, operation_amount = excluded.operation_amount,
           currency_code = excluded.currency_code, commission_rate = excluded.commission_rate,
           cashback_amount = excluded.cashback_amount, balance = excluded.balance,
           comment = excluded.comment, receipt_id = excluded.receipt_id,
           counter_edrpou = excluded.counter_edrpou, counter_iban = excluded.counter_iban,
           counter_name = excluded.counter_name, search_text = excluded.search_text,
           updated_at = excluded.updated_at`,
      )
      .bind(
        t.id, accountId, t.time, t.description ?? null, t.mcc ?? null, t.originalMcc ?? null,
        t.hold ? 1 : 0, t.amount, t.operationAmount ?? null, t.currencyCode ?? null,
        t.commissionRate ?? null, t.cashbackAmount ?? null, t.balance ?? null, t.comment ?? null,
        t.receiptId ?? null, t.counterEdrpou ?? null, t.counterIban ?? null, t.counterName ?? null,
        searchText(t), now,
      ),
  );
  // D1 batches run in one transaction; keep them modest.
  for (let i = 0; i < stmts.length; i += 100) await ctx.db.batch(stmts.slice(i, i + 100));
}
