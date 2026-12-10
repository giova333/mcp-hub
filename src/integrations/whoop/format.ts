/** Turns WHOOP records into compact, readable objects for Claude. */
import type { WhoopCycle, WhoopRecovery, WhoopSleep, WhoopWorkout } from "./api";

const KCAL_PER_KJ = 0.239006;

const round = (n: number | undefined | null, digits = 1): number | undefined =>
  n === undefined || n === null || !Number.isFinite(n) ? undefined : Math.round(n * 10 ** digits) / 10 ** digits;

export const hours = (milli: number | undefined): number | undefined =>
  milli === undefined ? undefined : round(milli / 3_600_000, 2);

const minutes = (milli: number | undefined): number | undefined =>
  milli === undefined ? undefined : Math.round(milli / 60_000);

export const kcal = (kj: number | undefined): number | undefined => (kj === undefined ? undefined : Math.round(kj * KCAL_PER_KJ));

function offsetMinutes(offset: string | undefined): number | undefined {
  const m = offset ? /^([+-])(\d{2}):?(\d{2})$/.exec(offset) : null;
  if (!m) return undefined;
  const v = Number(m[2]) * 60 + Number(m[3]);
  return m[1] === "-" ? -v : v;
}

function zoneOffsetMinutes(utcMs: number, timeZone: string): number {
  const parts: Record<string, string> = {};
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  });
  for (const p of dtf.formatToParts(new Date(utcMs))) parts[p.type] = p.value;
  const asUtc = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute));
  return Math.round((asUtc - Math.floor(utcMs / 60_000) * 60_000) / 60_000);
}

/**
 * "2026-12-09T23:41+02:00": local time where the record was made (WHOOP's timezone_offset),
 * or in the hub's time zone when WHOOP gives no offset.
 */
export function localTime(iso: string | null | undefined, offset: string | undefined, timeZone: string): string | undefined {
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso;
  const off = offsetMinutes(offset) ?? zoneOffsetMinutes(ms, timeZone);
  const local = new Date(ms + off * 60_000).toISOString().slice(0, 16);
  const sign = off < 0 ? "-" : "+";
  const abs = Math.abs(off);
  return `${local}${sign}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
}

export const localDate = (iso: string | null | undefined, offset: string | undefined, timeZone: string) =>
  localTime(iso, offset, timeZone)?.slice(0, 10);

export function cycleView(c: WhoopCycle, tz: string) {
  const s = c.score_state === "SCORED" ? c.score : undefined;
  return {
    id: c.id,
    start: localTime(c.start, c.timezone_offset, tz),
    end: localTime(c.end, c.timezone_offset, tz) ?? "ongoing",
    score_state: c.score_state === "SCORED" ? undefined : c.score_state,
    strain: round(s?.strain, 1),
    calories_kcal: kcal(s?.kilojoule),
    average_heart_rate: s?.average_heart_rate,
    max_heart_rate: s?.max_heart_rate,
  };
}

export function recoveryView(r: WhoopRecovery) {
  const s = r.score_state === "SCORED" ? r.score : undefined;
  return {
    cycle_id: r.cycle_id,
    sleep_id: r.sleep_id,
    recorded_at: r.created_at,
    score_state: r.score_state === "SCORED" ? undefined : r.score_state,
    recovery_percent: s?.recovery_score,
    hrv_rmssd_ms: round(s?.hrv_rmssd_milli, 1),
    resting_heart_rate: s?.resting_heart_rate,
    spo2_percent: round(s?.spo2_percentage, 1),
    skin_temp_celsius: round(s?.skin_temp_celsius, 2),
    still_calibrating: s?.user_calibrating || undefined,
  };
}

export function sleepView(sl: WhoopSleep, tz: string) {
  const s = sl.score_state === "SCORED" ? sl.score : undefined;
  const st = s?.stage_summary;
  const need = s?.sleep_needed;
  const asleep =
    st && st.total_light_sleep_time_milli !== undefined
      ? (st.total_light_sleep_time_milli ?? 0) + (st.total_slow_wave_sleep_time_milli ?? 0) + (st.total_rem_sleep_time_milli ?? 0)
      : undefined;
  const needed = need
    ? (need.baseline_milli ?? 0) + (need.need_from_sleep_debt_milli ?? 0) + (need.need_from_recent_strain_milli ?? 0) +
      (need.need_from_recent_nap_milli ?? 0)
    : undefined;
  return {
    id: sl.id,
    cycle_id: sl.cycle_id,
    nap: sl.nap || undefined,
    start: localTime(sl.start, sl.timezone_offset, tz),
    end: localTime(sl.end, sl.timezone_offset, tz),
    score_state: sl.score_state === "SCORED" ? undefined : sl.score_state,
    performance_percent: round(s?.sleep_performance_percentage, 0),
    efficiency_percent: round(s?.sleep_efficiency_percentage, 1),
    consistency_percent: round(s?.sleep_consistency_percentage, 0),
    respiratory_rate: round(s?.respiratory_rate, 1),
    asleep_hours: hours(asleep),
    in_bed_hours: hours(st?.total_in_bed_time_milli),
    awake_hours: hours(st?.total_awake_time_milli),
    light_hours: hours(st?.total_light_sleep_time_milli),
    deep_hours: hours(st?.total_slow_wave_sleep_time_milli),
    rem_hours: hours(st?.total_rem_sleep_time_milli),
    no_data_hours: st?.total_no_data_time_milli ? hours(st.total_no_data_time_milli) : undefined,
    sleep_cycles: st?.sleep_cycle_count,
    disturbances: st?.disturbance_count,
    sleep_needed_hours: hours(needed),
    sleep_needed_breakdown_hours: need
      ? {
          baseline: hours(need.baseline_milli),
          sleep_debt: hours(need.need_from_sleep_debt_milli),
          recent_strain: hours(need.need_from_recent_strain_milli),
          recent_nap: hours(need.need_from_recent_nap_milli),
        }
      : undefined,
  };
}

export function workoutView(w: WhoopWorkout, tz: string) {
  const s = w.score_state === "SCORED" ? w.score : undefined;
  const z = s?.zone_durations;
  return {
    id: w.id,
    sport: w.sport_name ?? (w.sport_id !== undefined ? `sport ${w.sport_id}` : undefined),
    start: localTime(w.start, w.timezone_offset, tz),
    end: localTime(w.end, w.timezone_offset, tz),
    duration_minutes: minutes(Date.parse(w.end) - Date.parse(w.start)),
    score_state: w.score_state === "SCORED" ? undefined : w.score_state,
    strain: round(s?.strain, 1),
    calories_kcal: kcal(s?.kilojoule),
    average_heart_rate: s?.average_heart_rate,
    max_heart_rate: s?.max_heart_rate,
    distance_km: s?.distance_meter !== undefined ? round(s.distance_meter / 1000, 2) : undefined,
    altitude_gain_m: round(s?.altitude_gain_meter, 0),
    heart_rate_recorded_percent: round(s?.percent_recorded, 0),
    minutes_in_zone: z
      ? {
          zone_0: minutes(z.zone_zero_milli),
          zone_1: minutes(z.zone_one_milli),
          zone_2: minutes(z.zone_two_milli),
          zone_3: minutes(z.zone_three_milli),
          zone_4: minutes(z.zone_four_milli),
          zone_5: minutes(z.zone_five_milli),
        }
      : undefined,
  };
}
