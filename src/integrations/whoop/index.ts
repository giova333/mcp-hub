/**
 * WHOOP integration: recovery, sleep, cycles (day strain), workouts, profile and body
 * measurements from the official WHOOP Developer API v2. Read-only.
 *
 * Unlike monobank there is no local copy: WHOOP allows 100 requests a minute, so tools read
 * live. Only the OAuth tokens are stored (see auth.ts).
 */
import type { Integration, IntegrationContext, ToolDef } from "../../types";
import { formatLocal, nowSec, parseDateInput } from "../../util";
import { PAGE_LIMIT, WHOOP_SCOPES, type CollectionQuery, type Page, type WhoopApi } from "./api";
import {
  WhoopNotConnectedError, connectPageUrl, keepAlive, loadTokens, routes, whoopEnv, withApi,
} from "./auth";
import { cycleView, localDate, recoveryView, sleepView, workoutView } from "./format";

const DAY = 86_400;
const MAX_LIMIT = 200;
const MAX_DAILY_DAYS = 62;

interface Range {
  startIso: string;
  endIso: string;
  from: number;
  to: number;
}

function readRange(args: Record<string, unknown>, ctx: IntegrationContext, defaultDays: number): Range {
  const to = typeof args.to === "string" && args.to.trim() ? parseDateInput(args.to, ctx.timezone, true) + 1 : nowSec();
  const from = typeof args.from === "string" && args.from.trim() ? parseDateInput(args.from, ctx.timezone) : to - defaultDays * DAY;
  if (from >= to) throw new Error(`"from" must be before "to".`);
  return {
    from,
    to,
    startIso: new Date(from * 1000).toISOString(),
    endIso: new Date(Math.min(to, nowSec() + 60) * 1000).toISOString(),
  };
}

function readLimit(args: Record<string, unknown>, fallback: number): number {
  const n = Number(args.limit ?? fallback);
  return Math.min(Math.max(Number.isFinite(n) ? Math.floor(n) : fallback, 1), MAX_LIMIT);
}

/** Reads pages until `limit` records or the end. Returns the token to continue, if any. */
async function collect<T>(
  fetchPage: (q: CollectionQuery) => Promise<Page<T>>,
  range: Range,
  limit: number,
  nextToken?: string,
): Promise<{ records: T[]; next_token?: string }> {
  const records: T[] = [];
  let token = nextToken;
  do {
    const page = await fetchPage({
      start: range.startIso,
      end: range.endIso,
      limit: Math.min(PAGE_LIMIT, limit - records.length),
      nextToken: token,
    });
    records.push(...(page.records ?? []));
    token = page.next_token || undefined;
  } while (token && records.length < limit);
  return { records, next_token: token };
}

function periodOf(range: Range, ctx: IntegrationContext) {
  return { from: formatLocal(range.from, ctx.timezone), to: formatLocal(range.to, ctx.timezone), timezone: ctx.timezone };
}

const moreNote = (token: string | undefined) =>
  token ? `More records exist. Call again with the same from/to and next_token "${token}", or narrow the dates.` : undefined;

async function listTool<T, V>(
  args: Record<string, unknown>,
  ctx: IntegrationContext,
  opts: {
    defaultDays: number;
    defaultLimit: number;
    fetch: (api: WhoopApi) => (q: CollectionQuery) => Promise<Page<T>>;
    keep?: (r: T) => boolean;
    view: (r: T) => V;
    key: string;
  },
) {
  const range = readRange(args, ctx, opts.defaultDays);
  const limit = readLimit(args, opts.defaultLimit);
  const nextToken = typeof args.next_token === "string" && args.next_token ? args.next_token : undefined;
  const { records, next_token } = await withApi(ctx, (api) => collect(opts.fetch(api), range, limit, nextToken));
  const kept = opts.keep ? records.filter(opts.keep) : records;
  return {
    period: periodOf(range, ctx),
    count: kept.length,
    note: moreNote(next_token),
    next_token,
    [opts.key]: kept.map(opts.view),
  };
}

// ---------- tools ----------

async function profileTool(_args: Record<string, unknown>, ctx: IntegrationContext) {
  return withApi(ctx, async (api) => {
    const [profile, body] = await Promise.allSettled([api.profile(), api.body()]);
    const p = profile.status === "fulfilled" ? profile.value : undefined;
    const b = body.status === "fulfilled" ? body.value : undefined;
    return {
      profile: p
        ? { user_id: p.user_id, first_name: p.first_name, last_name: p.last_name, email: p.email }
        : { error: String((profile as PromiseRejectedResult).reason?.message ?? profile) },
      body: b
        ? {
            height_cm: b.height_meter !== undefined ? Math.round(b.height_meter * 1000) / 10 : undefined,
            weight_kg: b.weight_kilogram !== undefined ? Math.round(b.weight_kilogram * 10) / 10 : undefined,
            max_heart_rate: b.max_heart_rate,
          }
        : { error: String((body as PromiseRejectedResult).reason?.message ?? body) },
    };
  });
}

function recoveryTool(args: Record<string, unknown>, ctx: IntegrationContext) {
  return listTool(args, ctx, {
    defaultDays: 7, defaultLimit: 25, key: "recoveries",
    fetch: (api) => (q) => api.recoveries(q),
    view: recoveryView,
  });
}

function sleepTool(args: Record<string, unknown>, ctx: IntegrationContext) {
  const includeNaps = args.include_naps !== false;
  return listTool(args, ctx, {
    defaultDays: 7, defaultLimit: 25, key: "sleeps",
    fetch: (api) => (q) => api.sleeps(q),
    keep: (s) => includeNaps || !s.nap,
    view: (s) => sleepView(s, ctx.timezone),
  });
}

function cyclesTool(args: Record<string, unknown>, ctx: IntegrationContext) {
  return listTool(args, ctx, {
    defaultDays: 7, defaultLimit: 25, key: "cycles",
    fetch: (api) => (q) => api.cycles(q),
    view: (c) => cycleView(c, ctx.timezone),
  });
}

function workoutsTool(args: Record<string, unknown>, ctx: IntegrationContext) {
  const sport = typeof args.sport === "string" && args.sport.trim() ? args.sport.trim().toLowerCase() : undefined;
  return listTool(args, ctx, {
    defaultDays: 30, defaultLimit: 50, key: "workouts",
    fetch: (api) => (q) => api.workouts(q),
    keep: (w) => !sport || (w.sport_name ?? "").toLowerCase().includes(sport),
    view: (w) => workoutView(w, ctx.timezone),
  });
}

/** One row per physiological cycle (roughly one day): recovery, main sleep, day strain, workouts. */
async function dailyTool(args: Record<string, unknown>, ctx: IntegrationContext) {
  const range = readRange(args, ctx, 7);
  if (range.to - range.from > MAX_DAILY_DAYS * DAY) throw new Error(`Ask for at most ${MAX_DAILY_DAYS} days at a time.`);
  const all = MAX_DAILY_DAYS * 3;
  const [cycles, recoveries, sleeps, workouts] = await withApi(ctx, async (api) => {
    // One after another: four parallel page loops could trip WHOOP's per-minute limit on long ranges.
    const c = await collect((q) => api.cycles(q), range, all);
    // The first cycle's sleep and recovery may sit just before "from": look a day earlier.
    const wider: Range = { ...range, startIso: new Date((range.from - DAY) * 1000).toISOString() };
    const r = await collect((q) => api.recoveries(q), wider, all);
    const s = await collect((q) => api.sleeps(q), wider, all);
    const w = await collect((q) => api.workouts(q), range, all);
    return [c.records, r.records, s.records, w.records] as const;
  });
  const tz = ctx.timezone;
  const days = cycles
    .slice()
    .sort((a, b) => Date.parse(a.start) - Date.parse(b.start))
    .map((c) => {
      const rec = recoveries.find((r) => r.cycle_id === c.id);
      const mainSleep =
        sleeps.find((s) => s.id === rec?.sleep_id) ?? sleeps.find((s) => s.cycle_id === c.id && !s.nap);
      const naps = sleeps.filter((s) => s.cycle_id === c.id && s.nap);
      const cStart = Date.parse(c.start);
      const cEnd = c.end ? Date.parse(c.end) : Number.POSITIVE_INFINITY;
      const dayWorkouts = workouts.filter((w) => Date.parse(w.start) >= cStart && Date.parse(w.start) < cEnd);
      const sv = mainSleep ? sleepView(mainSleep, tz) : undefined;
      const rv = rec ? recoveryView(rec) : undefined;
      const cv = cycleView(c, tz);
      return {
        day: localDate(mainSleep?.end ?? c.start, mainSleep?.timezone_offset ?? c.timezone_offset, tz),
        cycle_id: c.id,
        cycle_start: cv.start,
        cycle_end: cv.end,
        recovery_percent: rv?.recovery_percent,
        hrv_rmssd_ms: rv?.hrv_rmssd_ms,
        resting_heart_rate: rv?.resting_heart_rate,
        recovery_state: rv?.score_state,
        sleep: sv
          ? {
              start: sv.start, end: sv.end, asleep_hours: sv.asleep_hours, performance_percent: sv.performance_percent,
              needed_hours: sv.sleep_needed_hours, deep_hours: sv.deep_hours, rem_hours: sv.rem_hours,
              score_state: sv.score_state,
            }
          : undefined,
        naps: naps.length || undefined,
        day_strain: cv.strain,
        calories_kcal: cv.calories_kcal,
        workouts: dayWorkouts.length
          ? dayWorkouts.map((w) => {
              const v = workoutView(w, tz);
              return { sport: v.sport, start: v.start, minutes: v.duration_minutes, strain: v.strain };
            })
          : undefined,
      };
    });
  return {
    period: periodOf(range, ctx),
    note:
      "\"day\" is the local date you woke up from the cycle's main sleep (or the cycle's start date when there is no sleep). " +
      "The latest cycle is still open, so its strain keeps growing during the day.",
    days,
  };
}

async function statusTool(_args: Record<string, unknown>, ctx: IntegrationContext) {
  const tokens = await loadTokens(ctx);
  const granted = tokens?.scope?.split(" ").filter(Boolean);
  return {
    linked: Boolean(tokens),
    linked_since: tokens ? formatLocal(tokens.connected_at, ctx.timezone) : undefined,
    token_refreshed: tokens ? formatLocal(tokens.refreshed_at, ctx.timezone) : undefined,
    access_token_valid_until: tokens ? formatLocal(tokens.expires_at, ctx.timezone) : undefined,
    can_refresh: tokens ? Boolean(tokens.refresh_token) : undefined,
    granted_scopes: granted,
    missing_scopes: granted ? WHOOP_SCOPES.filter((s) => !granted.includes(s)) : undefined,
    last_auth_error: await ctx.state.get("auth_error"),
    last_cron_error: await ctx.state.get("last_cron_error"),
    link_page: connectPageUrl(ctx),
    hint: tokens ? undefined : "Open the link page in a browser to link a WHOOP account.",
  };
}

// ---------- definition ----------

const dateHelp = "Date as YYYY-MM-DD (local day in the server's time zone) or ISO date-time.";
const rangeProps = {
  from: { type: "string", description: `Start. ${dateHelp}` },
  to: { type: "string", description: `End, inclusive. ${dateHelp} Defaults to now.` },
};
const pageProps = {
  limit: { type: "integer", description: `Max records, 1 to ${MAX_LIMIT}.` },
  next_token: { type: "string", description: "Continue a previous call: pass its next_token with the same from/to." },
};

const tool = (
  name: string, title: string, description: string, properties: Record<string, Record<string, unknown>>,
  run: ToolDef["run"],
): ToolDef => ({
  name, title, description, readOnly: true, run,
  inputSchema: { type: "object", properties, additionalProperties: false },
});

export const whoop: Integration = {
  id: "whoop",
  title: "WHOOP",
  summary:
    "WHOOP band data: recovery (HRV, resting heart rate), sleep, day strain, workouts, profile. Times are local to where each record was made.",
  isConfigured: (env) => Boolean(whoopEnv(env).WHOOP_CLIENT_ID && whoopEnv(env).WHOOP_CLIENT_SECRET),
  routes,
  async scheduled(ctx) {
    const result = await keepAlive(ctx);
    if (result === "token refreshed") await ctx.state.set("last_cron", { at: nowSec(), result });
  },
  tools: [
    tool(
      "daily_summary", "WHOOP daily summary",
      "One row per day (WHOOP physiological cycle): recovery %, HRV, resting heart rate, main sleep (hours asleep, performance, need), day strain, calories and workouts. Best first tool for questions like 'how did I sleep and recover this week'. Defaults to the last 7 days; at most 62 days.",
      rangeProps, dailyTool,
    ),
    tool(
      "recovery", "WHOOP recovery",
      "Recovery scores newest first: recovery %, HRV (RMSSD, ms), resting heart rate, SpO2, skin temperature. Defaults to the last 7 days.",
      { ...rangeProps, ...pageProps }, recoveryTool,
    ),
    tool(
      "sleep", "WHOOP sleep",
      "Sleeps newest first, with start and end, hours asleep, light, deep (slow wave) and REM sleep, awake time, performance, efficiency, consistency, respiratory rate, disturbances and sleep needed. Defaults to the last 7 days.",
      { ...rangeProps, ...pageProps, include_naps: { type: "boolean", description: "Include naps. Default true." } },
      sleepTool,
    ),
    tool(
      "cycles", "WHOOP cycles and strain",
      "Physiological cycles (about a day each, from falling asleep to falling asleep) newest first, with day strain (0 to 21), calories and heart rate. The newest cycle is still open. Defaults to the last 7 days.",
      { ...rangeProps, ...pageProps }, cyclesTool,
    ),
    tool(
      "workouts", "WHOOP workouts",
      "Workouts and recovery activities newest first: sport, time, duration, strain, calories, heart rate, distance and minutes in each heart rate zone. Defaults to the last 30 days.",
      { ...rangeProps, ...pageProps, sport: { type: "string", description: "Only sports whose name contains this text, e.g. running or jiu jitsu." } },
      workoutsTool,
    ),
    tool(
      "profile", "WHOOP profile and body",
      "The linked WHOOP member's name and email, and body measurements: height, weight and max heart rate.",
      {}, profileTool,
    ),
    tool(
      "status", "WHOOP link status",
      "Whether a WHOOP account is linked, which scopes were granted, when the token was last refreshed, recent errors, and the page to link it. Use when WHOOP tools fail.",
      {}, statusTool,
    ),
  ],
};

export { WhoopNotConnectedError };
