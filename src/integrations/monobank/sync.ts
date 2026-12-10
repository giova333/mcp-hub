/**
 * Keeps a local copy of the statement so tools answer at once, within monobank's rule of one
 * personal call per minute. Each cron tick (every minute) makes at most one call:
 *   1. refresh client-info (accounts, jars, balances) when older than 6 hours;
 *   2. register the webhook, so new transactions arrive on their own;
 *   3. first fetch for an account that has none (last 3 days);
 *   4. catch up forward when the newest data is stale;
 *   5. otherwise backfill older history in 31-day steps, up to MONOBANK_HISTORY_DAYS.
 */
import type { IntegrationContext } from "../../types";
import { errorMessage, nowSec } from "../../util";
import { MonoHttpError, STATEMENT_PAGE_LIMIT } from "./api";
import {
  callIfAllowed, getClientInfo, saveClientInfo, secondsUntilCallAllowed, syncRows, toCached, updateSync,
  upsertItems, type SyncRow,
} from "./store";

const DAY = 86_400;
const BACKFILL_WINDOW = 31 * DAY; // API allows 31 days + 1 hour
const FORWARD_WINDOW = 3 * DAY;
const OVERLAP = 600; // re-read the last 10 minutes so late-posted items aren't missed
const CLIENT_INFO_MAX_AGE = 6 * 3600;

export function historyDays(ctx: IntegrationContext): number {
  const n = Number(ctx.env.MONOBANK_HISTORY_DAYS ?? "365");
  return Number.isFinite(n) && n > 0 ? Math.min(n, 3650) : 365;
}

export function webhookUrl(ctx: IntegrationContext): string | undefined {
  if (!ctx.publicOrigin || !ctx.env.WEBHOOK_SECRET) return undefined;
  return `${ctx.publicOrigin}/hooks/monobank/${ctx.env.WEBHOOK_SECRET}`;
}

/** How stale the newest data may get: webhooks keep it fresh, polling is a safety net. */
function freshnessLimit(webhookActive: boolean): number {
  return webhookActive ? 6 * 3600 : 15 * 60;
}

type Job =
  | { kind: "initial"; row: SyncRow }
  | { kind: "forward"; row: SyncRow }
  | { kind: "backfill"; row: SyncRow };

function pickJob(rows: SyncRow[], now: number, webhookActive: boolean, targetFrom: number): Job | undefined {
  const initial = rows.find((r) => r.covered_to == null);
  if (initial) return { kind: "initial", row: initial };
  const stale = rows
    .filter((r) => r.covered_to! < now - freshnessLimit(webhookActive))
    .sort((a, b) => a.covered_to! - b.covered_to!)[0];
  if (stale) return { kind: "forward", row: stale };
  const backfill = rows
    .filter((r) => !r.backfill_done && r.covered_from! > targetFrom)
    .sort((a, b) => b.covered_from! - a.covered_from!)[0];
  if (backfill) return { kind: "backfill", row: backfill };
  return undefined;
}

export async function syncStep(ctx: IntegrationContext): Promise<string> {
  const now = nowSec();
  const info = await getClientInfo(ctx);

  if (!info || now - info.fetchedAt > CLIENT_INFO_MAX_AGE) {
    const fresh = await callIfAllowed(ctx, (a) => a.clientInfo());
    if (!fresh) return "waiting for the per-minute limit";
    await saveClientInfo(ctx, toCached(fresh));
    return "refreshed accounts";
  }

  const hookUrl = webhookUrl(ctx);
  if (hookUrl && info.webHookUrl !== hookUrl) {
    const lastTry = (await ctx.state.get<number>("webhook_set_at")) ?? 0;
    if (now - lastTry > 3600) {
      if ((await secondsUntilCallAllowed(ctx)) > 0) return "waiting for the per-minute limit";
      await ctx.state.set("webhook_set_at", now);
      try {
        await callIfAllowed(ctx, (a) => a.setWebhook(hookUrl));
      } catch (e) {
        await ctx.state.set("webhook_error", { at: now, message: errorMessage(e) });
        throw e;
      }
      await ctx.state.delete("webhook_error");
      // Trust it until the next client-info refresh confirms it.
      await ctx.state.set("client_info", { ...info, webHookUrl: hookUrl });
      return "registered webhook";
    }
  }

  const webhookActive = Boolean(hookUrl && info.webHookUrl === hookUrl);
  const targetFrom = now - historyDays(ctx) * DAY;
  const job = pickJob(await syncRows(ctx), now, webhookActive, targetFrom);
  if (!job) return "up to date";

  const { row } = job;
  let from: number;
  let to: number;
  if (job.kind === "initial") {
    to = now;
    from = now - (row.forward_window ?? FORWARD_WINDOW);
  } else if (job.kind === "forward") {
    from = row.covered_to! - OVERLAP;
    to = Math.min(now, from + (row.forward_window ?? FORWARD_WINDOW));
  } else {
    to = row.covered_from!;
    from = Math.max(targetFrom, to - BACKFILL_WINDOW);
  }

  let items;
  try {
    items = await callIfAllowed(ctx, (a) => a.statement(row.account_id, from, to));
  } catch (e) {
    await updateSync(ctx, row.account_id, { last_error: errorMessage(e) });
    // A 400 on old dates means the bank won't give more history: stop backfilling this account.
    if (job.kind === "backfill" && e instanceof MonoHttpError && e.status === 400) {
      await updateSync(ctx, row.account_id, { backfill_done: 1 });
    }
    throw e;
  }
  if (!items) return "waiting for the per-minute limit";
  await upsertItems(ctx, row.account_id, items);

  const full = items.length >= STATEMENT_PAGE_LIMIT;
  const oldest = items.length ? Math.min(...items.map((i) => i.time)) : from;

  if (job.kind === "initial") {
    // Items come newest first, so a full page covers [oldest, to] without gaps.
    await updateSync(ctx, row.account_id, {
      covered_to: to, covered_from: full ? oldest : from, forward_window: null, last_error: null,
    });
  } else if (job.kind === "forward") {
    if (full) {
      // The page was cut off and would leave a gap: retry next minute with a smaller window.
      await updateSync(ctx, row.account_id, { forward_window: Math.max(3600, Math.floor((to - from) / 4)) });
      return `forward window shrunk for ${row.account_id}`;
    }
    await updateSync(ctx, row.account_id, { covered_to: to, forward_window: null, last_error: null });
  } else {
    const newFrom = full ? oldest : from;
    await updateSync(ctx, row.account_id, {
      covered_from: newFrom,
      backfill_done: !full && from <= targetFrom ? 1 : 0,
      last_error: null,
    });
  }
  return `${job.kind}: ${items.length} items for ${row.account_id}`;
}
