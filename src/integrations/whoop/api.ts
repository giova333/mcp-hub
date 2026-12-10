/**
 * Thin client for the WHOOP Developer API v2 (read-only) and its OAuth 2.0 token endpoint.
 * Docs: https://developer.whoop.com/api/ , OAuth: https://developer.whoop.com/docs/developing/oauth
 */

export const DEFAULT_API_BASE = "https://api.prod.whoop.com/developer";
export const DEFAULT_OAUTH_BASE = "https://api.prod.whoop.com/oauth/oauth2";

/** `offline` is what makes WHOOP issue a refresh token. */
export const WHOOP_SCOPES = [
  "offline",
  "read:profile",
  "read:body_measurement",
  "read:cycles",
  "read:recovery",
  "read:sleep",
  "read:workout",
];

/** WHOOP returns at most 25 records per page. */
export const PAGE_LIMIT = 25;

export type ScoreState = "SCORED" | "PENDING_SCORE" | "UNSCORABLE";

export interface WhoopProfile {
  user_id: number;
  email?: string;
  first_name?: string;
  last_name?: string;
}

export interface WhoopBody {
  height_meter?: number;
  weight_kilogram?: number;
  max_heart_rate?: number;
}

export interface WhoopCycle {
  id: number;
  user_id: number;
  created_at: string;
  updated_at: string;
  start: string;
  end?: string | null;
  timezone_offset?: string;
  score_state: ScoreState;
  score?: { strain?: number; kilojoule?: number; average_heart_rate?: number; max_heart_rate?: number };
}

export interface WhoopRecovery {
  cycle_id: number;
  sleep_id?: string;
  user_id: number;
  created_at: string;
  updated_at: string;
  score_state: ScoreState;
  score?: {
    user_calibrating?: boolean;
    recovery_score?: number;
    resting_heart_rate?: number;
    hrv_rmssd_milli?: number;
    spo2_percentage?: number;
    skin_temp_celsius?: number;
  };
}

export interface WhoopSleep {
  id: string;
  cycle_id?: number;
  user_id: number;
  created_at: string;
  updated_at: string;
  start: string;
  end: string;
  timezone_offset?: string;
  nap: boolean;
  score_state: ScoreState;
  score?: {
    stage_summary?: {
      total_in_bed_time_milli?: number;
      total_awake_time_milli?: number;
      total_no_data_time_milli?: number;
      total_light_sleep_time_milli?: number;
      total_slow_wave_sleep_time_milli?: number;
      total_rem_sleep_time_milli?: number;
      sleep_cycle_count?: number;
      disturbance_count?: number;
    };
    sleep_needed?: {
      baseline_milli?: number;
      need_from_sleep_debt_milli?: number;
      need_from_recent_strain_milli?: number;
      need_from_recent_nap_milli?: number;
    };
    respiratory_rate?: number;
    sleep_performance_percentage?: number;
    sleep_consistency_percentage?: number;
    sleep_efficiency_percentage?: number;
  };
}

export interface WhoopWorkout {
  id: string;
  user_id: number;
  created_at: string;
  updated_at: string;
  start: string;
  end: string;
  timezone_offset?: string;
  sport_name?: string;
  sport_id?: number;
  score_state: ScoreState;
  score?: {
    strain?: number;
    average_heart_rate?: number;
    max_heart_rate?: number;
    kilojoule?: number;
    percent_recorded?: number;
    distance_meter?: number;
    altitude_gain_meter?: number;
    altitude_change_meter?: number;
    zone_durations?: {
      zone_zero_milli?: number;
      zone_one_milli?: number;
      zone_two_milli?: number;
      zone_three_milli?: number;
      zone_four_milli?: number;
      zone_five_milli?: number;
    };
  };
}

export interface Page<T> {
  records: T[];
  next_token?: string | null;
}

export interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  token_type?: string;
}

/** WHOOP answered 429. */
export class WhoopRateLimitedError extends Error {
  constructor(resetSeconds: string | null) {
    super(
      `WHOOP's rate limit was reached (100 requests a minute, 10,000 a day).` +
        (resetSeconds ? ` Try again in ${resetSeconds} s.` : " Try again in a minute."),
    );
  }
}

export class WhoopHttpError extends Error {
  constructor(readonly status: number, body: string) {
    super(`WHOOP answered ${status}: ${body.slice(0, 200)}`);
  }
}

/** The token endpoint refused the grant: the link to WHOOP has to be made again. */
export class WhoopGrantError extends Error {
  constructor(readonly status: number, readonly code: string, description: string) {
    super(`WHOOP refused the token request (${code}${description ? `: ${description}` : ""}).`);
  }
}

export interface CollectionQuery {
  /** ISO date-time, inclusive. */
  start?: string;
  /** ISO date-time, exclusive. WHOOP uses now when omitted. */
  end?: string;
  limit?: number;
  nextToken?: string;
}

export class WhoopApi {
  constructor(private readonly accessToken: string, private readonly base = DEFAULT_API_BASE) {}

  private async get<T>(path: string, query: Record<string, string | number | undefined> = {}): Promise<T> {
    const url = new URL(this.base.replace(/\/$/, "") + path);
    for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== "") url.searchParams.set(k, String(v));
    const res = await fetch(url.toString(), {
      headers: { Authorization: `Bearer ${this.accessToken}`, Accept: "application/json" },
    });
    if (res.status === 429) throw new WhoopRateLimitedError(res.headers.get("X-RateLimit-Reset"));
    const text = await res.text();
    if (!res.ok) throw new WhoopHttpError(res.status, text);
    return (text ? JSON.parse(text) : null) as T;
  }

  private collection<T>(path: string, q: CollectionQuery): Promise<Page<T>> {
    return this.get<Page<T>>(path, {
      start: q.start,
      end: q.end,
      limit: Math.min(Math.max(q.limit ?? PAGE_LIMIT, 1), PAGE_LIMIT),
      nextToken: q.nextToken,
    });
  }

  profile(): Promise<WhoopProfile> {
    return this.get("/v2/user/profile/basic");
  }

  body(): Promise<WhoopBody> {
    return this.get("/v2/user/measurement/body");
  }

  cycles(q: CollectionQuery): Promise<Page<WhoopCycle>> {
    return this.collection("/v2/cycle", q);
  }

  recoveries(q: CollectionQuery): Promise<Page<WhoopRecovery>> {
    return this.collection("/v2/recovery", q);
  }

  sleeps(q: CollectionQuery): Promise<Page<WhoopSleep>> {
    return this.collection("/v2/activity/sleep", q);
  }

  workouts(q: CollectionQuery): Promise<Page<WhoopWorkout>> {
    return this.collection("/v2/activity/workout", q);
  }

  /** Ends this app's access to the WHOOP account (DELETE /v2/user/access). */
  async revokeAccess(): Promise<void> {
    const res = await fetch(this.base.replace(/\/$/, "") + "/v2/user/access", {
      method: "DELETE",
      headers: { Authorization: `Bearer ${this.accessToken}` },
    });
    if (!res.ok && res.status !== 401) throw new WhoopHttpError(res.status, await res.text());
  }
}

/** POSTs a form to WHOOP's token endpoint. Client credentials go in the body, as WHOOP's samples do. */
export async function tokenRequest(oauthBase: string, params: Record<string, string>): Promise<TokenResponse> {
  const res = await fetch(oauthBase.replace(/\/$/, "") + "/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams(params).toString(),
  });
  const text = await res.text();
  let body: Record<string, unknown> = {};
  try {
    body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    // keep the raw text for the error below
  }
  if (!res.ok) {
    const code = typeof body.error === "string" ? body.error : "";
    if (res.status === 400 || res.status === 401 || code === "invalid_grant") {
      throw new WhoopGrantError(res.status, code || `http_${res.status}`, String(body.error_description ?? ""));
    }
    throw new WhoopHttpError(res.status, text);
  }
  if (typeof body.access_token !== "string") throw new WhoopHttpError(res.status, "token response has no access_token");
  return body as unknown as TokenResponse;
}
