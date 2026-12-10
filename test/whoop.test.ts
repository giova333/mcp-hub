/**
 * End-to-end test of the WHOOP integration: runs the real Worker locally (wrangler dev, local
 * D1 and KV) against a mock WHOOP API, links an account through the OAuth pages, then calls
 * every whoop_* tool over MCP. Checks paging past 25 records, token refresh on expiry and on
 * 401, refresh-token rotation and that concurrent calls refresh only once.
 *
 * Run: npm test   (needs `npm install` first; takes about 20 seconds)
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createHash, randomBytes } from "node:crypto";

const ROOT = resolve(import.meta.dirname, "..");
const HUB_PORT = 8799;
const HUB = `http://127.0.0.1:${HUB_PORT}`;
const PASSWORD = "test-owner-password";
const CLIENT_ID = "whoop-client-id";
const CLIENT_SECRET = "whoop-client-secret";
const DAY_MS = 86_400_000;

// ---------- mock WHOOP ----------

const mock = {
  issuedCode: "",
  access: new Set<string>(),
  refresh: "",
  refreshCalls: 0,
  nextExpiresIn: 3600,
  maxLimitSeen: 0,
  revoked: false,
};
let seq = 0;

function issueTokens(scope: string) {
  seq++;
  mock.access.clear();
  const access = `access-${seq}`;
  mock.access.add(access);
  mock.refresh = `refresh-${seq}`;
  return { access_token: access, refresh_token: mock.refresh, expires_in: mock.nextExpiresIn, scope, token_type: "bearer" };
}

const NOW = Date.now();
const iso = (ms: number) => new Date(ms).toISOString();
// 40 days of data, newest first, like WHOOP.
const cycles = Array.from({ length: 40 }, (_, i) => {
  const start = NOW - (i + 1) * DAY_MS + 3600_000;
  return {
    id: 1000 + i, user_id: 7, created_at: iso(start), updated_at: iso(start), start: iso(start),
    end: i === 0 ? null : iso(start + DAY_MS), timezone_offset: "+02:00", score_state: "SCORED",
    score: { strain: 10 + (i % 7), kilojoule: 10000, average_heart_rate: 60, max_heart_rate: 170 },
  };
});
const sleeps = cycles.flatMap((c, i) => {
  const s = Date.parse(c.start);
  const main = {
    id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`, cycle_id: c.id, user_id: 7,
    created_at: c.start, updated_at: c.start, start: iso(s), end: iso(s + 8 * 3600_000), timezone_offset: "+02:00",
    nap: false, score_state: "SCORED",
    score: {
      stage_summary: {
        total_in_bed_time_milli: 8 * 3600_000, total_awake_time_milli: 1800_000, total_no_data_time_milli: 0,
        total_light_sleep_time_milli: 4 * 3600_000, total_slow_wave_sleep_time_milli: 1.5 * 3600_000,
        total_rem_sleep_time_milli: 2 * 3600_000, sleep_cycle_count: 5, disturbance_count: 9,
      },
      sleep_needed: {
        baseline_milli: 7.5 * 3600_000, need_from_sleep_debt_milli: 1800_000,
        need_from_recent_strain_milli: 600_000, need_from_recent_nap_milli: 0,
      },
      respiratory_rate: 15.2, sleep_performance_percentage: 91, sleep_consistency_percentage: 80,
      sleep_efficiency_percentage: 93.4,
    },
  };
  const nap = i === 2 ? [{ ...main, id: "nap-1", nap: true, start: iso(s + 14 * 3600_000), end: iso(s + 15 * 3600_000) }] : [];
  return [...nap, main];
});
const recoveries = cycles.map((c, i) => ({
  cycle_id: c.id, sleep_id: sleeps.find((s) => s.cycle_id === c.id && !s.nap)!.id, user_id: 7,
  created_at: iso(Date.parse(c.start) + 8 * 3600_000), updated_at: c.start,
  score_state: i === 0 ? "PENDING_SCORE" : "SCORED",
  score: { user_calibrating: false, recovery_score: 50 + i, resting_heart_rate: 52, hrv_rmssd_milli: 61.234, spo2_percentage: 96.5, skin_temp_celsius: 33.71 },
}));
const workouts = Array.from({ length: 60 }, (_, i) => {
  const start = NOW - i * 12 * 3600_000 - 3600_000;
  return {
    id: `11111111-0000-4000-8000-${String(i).padStart(12, "0")}`, user_id: 7, created_at: iso(start), updated_at: iso(start),
    start: iso(start), end: iso(start + 90 * 60_000), timezone_offset: "+02:00",
    sport_name: i % 2 ? "running" : "jiu jitsu", sport_id: i % 2 ? 0 : 38, score_state: "SCORED",
    score: {
      strain: 12.345, average_heart_rate: 140, max_heart_rate: 180, kilojoule: 2000, percent_recorded: 100,
      distance_meter: i % 2 ? 10000 : undefined, altitude_gain_meter: 50, altitude_change_meter: 0,
      zone_durations: { zone_zero_milli: 0, zone_one_milli: 600_000, zone_two_milli: 1800_000, zone_three_milli: 1800_000, zone_four_milli: 900_000, zone_five_milli: 300_000 },
    },
  };
});

async function readBody(req: IncomingMessage): Promise<string> {
  let s = "";
  for await (const chunk of req) s += chunk;
  return s;
}

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

function page<T extends { start?: string; created_at: string; end?: string | null }>(list: T[], url: URL, res: ServerResponse) {
  const limit = Number(url.searchParams.get("limit") ?? "10");
  mock.maxLimitSeen = Math.max(mock.maxLimitSeen, limit);
  if (limit > 25) return send(res, 400, { error: "limit must be <= 25" });
  const start = Date.parse(url.searchParams.get("start") ?? "1970-01-01T00:00:00Z");
  const end = url.searchParams.has("end") ? Date.parse(url.searchParams.get("end")!) : Date.now();
  const filtered = list.filter((r) => {
    const s = Date.parse(r.start ?? r.created_at);
    const e = r.end ? Date.parse(r.end) : Date.now();
    return e >= start && s < end;
  });
  const offset = Number(url.searchParams.get("nextToken") ? Buffer.from(url.searchParams.get("nextToken")!, "base64").toString() : "0");
  const slice = filtered.slice(offset, offset + limit);
  const next = offset + limit < filtered.length ? Buffer.from(String(offset + limit)).toString("base64") : null;
  send(res, 200, { records: slice, next_token: next });
}

async function handleMock(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url!, "http://x");
  if (url.pathname === "/oauth/oauth2/token" && req.method === "POST") {
    assert.equal(req.headers["content-type"], "application/x-www-form-urlencoded");
    const p = new URLSearchParams(await readBody(req));
    if (p.get("client_id") !== CLIENT_ID || p.get("client_secret") !== CLIENT_SECRET) return send(res, 401, { error: "invalid_client" });
    if (p.get("grant_type") === "authorization_code") {
      if (p.get("code") !== mock.issuedCode || p.get("redirect_uri") !== `${HUB}/integrations/whoop/callback`) {
        return send(res, 400, { error: "invalid_grant" });
      }
      mock.issuedCode = "";
      return send(res, 200, issueTokens("offline read:profile read:body_measurement read:cycles read:recovery read:sleep read:workout"));
    }
    if (p.get("grant_type") === "refresh_token") {
      if (p.get("scope") !== "offline" || p.get("refresh_token") !== mock.refresh) return send(res, 400, { error: "invalid_grant" });
      mock.refreshCalls++;
      return send(res, 200, issueTokens("offline read:profile read:body_measurement read:cycles read:recovery read:sleep read:workout"));
    }
    return send(res, 400, { error: "unsupported_grant_type" });
  }
  const auth = (req.headers.authorization ?? "").replace(/^Bearer /, "");
  if (!mock.access.has(auth)) return send(res, 401, { error: "unauthorized" });
  switch (url.pathname) {
    case "/developer/v2/user/profile/basic":
      return send(res, 200, { user_id: 7, email: "athlete@example.com", first_name: "Test", last_name: "Athlete" });
    case "/developer/v2/user/measurement/body":
      return send(res, 200, { height_meter: 1.805, weight_kilogram: 81.27, max_heart_rate: 192 });
    case "/developer/v2/cycle":
      return page(cycles, url, res);
    case "/developer/v2/recovery":
      return page(recoveries, url, res);
    case "/developer/v2/activity/sleep":
      return page(sleeps, url, res);
    case "/developer/v2/activity/workout":
      return page(workouts, url, res);
    case "/developer/v2/user/access":
      if (req.method === "DELETE") {
        mock.revoked = true;
        res.writeHead(204).end();
        return;
      }
  }
  send(res, 404, { error: "not found" });
}

// ---------- hub process ----------

let mockServer: Server;
let mockPort = 0;
let hub: ChildProcess;
let workDir = "";
let hubLog = "";

async function waitFor(fn: () => boolean, ms: number, what: string) {
  const until = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > until) throw new Error(`Timed out waiting for ${what}.\n${hubLog.slice(-3000)}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

before(async () => {
  mockServer = createServer((req, res) => {
    handleMock(req, res).catch((e) => send(res, 500, { error: String(e) }));
  });
  await new Promise<void>((r) => mockServer.listen(0, "127.0.0.1", r));
  mockPort = (mockServer.address() as { port: number }).port;

  // A copy of wrangler.jsonc without global_fetch_strictly_public, so the Worker may call the mock on 127.0.0.1.
  workDir = mkdtempSync(join(tmpdir(), "mcp-hub-test-"));
  const config = readFileSync(join(ROOT, "wrangler.jsonc"), "utf8")
    .replace(/"compatibility_flags":\s*\[[^\]]*\],?/, "")
    .replace(/"main":\s*"src\/index.ts"/, `"main": ${JSON.stringify(join(ROOT, "src/index.ts"))}`)
    .replace(/"migrations_dir":\s*"migrations"/, `"migrations_dir": ${JSON.stringify(join(ROOT, "migrations"))}`)
    .replace(/"\$schema":[^\n]*\n/, "");
  const configPath = join(workDir, "wrangler.jsonc");
  writeFileSync(configPath, config);
  const persist = join(workDir, "state");
  const env = { ...process.env, NO_PROXY: "127.0.0.1,localhost", WRANGLER_SEND_METRICS: "false", CI: "1" };
  const wrangler = join(ROOT, "node_modules/.bin/wrangler");
  execFileSync(wrangler, ["d1", "migrations", "apply", "mcp-hub", "--local", "-c", configPath, "--persist-to", persist], { env, stdio: "pipe" });

  const vars = {
    OWNER_PASSWORD: PASSWORD,
    WHOOP_CLIENT_ID: CLIENT_ID,
    WHOOP_CLIENT_SECRET: CLIENT_SECRET,
    WHOOP_API_BASE: `http://127.0.0.1:${mockPort}/developer`,
    WHOOP_OAUTH_BASE: `http://127.0.0.1:${mockPort}/oauth/oauth2`,
    ENABLED_INTEGRATIONS: "whoop",
  };
  const args = ["dev", "-c", configPath, "--local", "--ip", "127.0.0.1", "--port", String(HUB_PORT), "--persist-to", persist,
    "--show-interactive-dev-session=false", ...Object.entries(vars).flatMap(([k, v]) => ["--var", `${k}:${v}`])];
  hub = spawn(wrangler, args, { env, stdio: ["ignore", "pipe", "pipe"] });
  hub.stdout!.on("data", (d) => (hubLog += d));
  hub.stderr!.on("data", (d) => (hubLog += d));
  await waitFor(() => /Ready on/.test(hubLog), 60_000, "wrangler dev");
});

after(async () => {
  hub?.kill("SIGTERM");
  await new Promise<void>((r) => mockServer?.close(() => r()));
  if (workDir) rmSync(workDir, { recursive: true, force: true });
});

// ---------- helpers ----------

let hubToken = "";

async function hubSignIn(): Promise<string> {
  const redirect = "http://127.0.0.1:9/callback";
  const reg = await fetch(`${HUB}/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "test", redirect_uris: [redirect], token_endpoint_auth_method: "none" }),
  });
  assert.equal(reg.status, 201, await reg.clone().text());
  const { client_id } = (await reg.json()) as { client_id: string };
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const authUrl = new URL(`${HUB}/authorize`);
  for (const [k, v] of Object.entries({
    response_type: "code", client_id, redirect_uri: redirect, code_challenge: challenge,
    code_challenge_method: "S256", state: "abcdefgh", resource: `${HUB}/mcp/whoop`,
  })) authUrl.searchParams.set(k, v);
  const consent = await fetch(authUrl, { redirect: "manual" });
  const html = await consent.text();
  const handle = /name="handle" value="([^"]+)"/.exec(html)?.[1];
  assert.ok(handle, html.slice(0, 500));
  const cookies = consent.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  const approve = await fetch(authUrl, {
    method: "POST", redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: cookies },
    body: new URLSearchParams({ handle, password: PASSWORD, decision: "approve" }).toString(),
  });
  assert.equal(approve.status, 302, await approve.clone().text());
  const code = new URL(approve.headers.get("location")!).searchParams.get("code")!;
  const tok = await fetch(`${HUB}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirect, client_id, code_verifier: verifier, resource: `${HUB}/mcp/whoop` }).toString(),
  });
  assert.equal(tok.status, 200, await tok.clone().text());
  return ((await tok.json()) as { access_token: string }).access_token;
}

let rpcId = 0;
async function call(name: string, args: Record<string, unknown> = {}): Promise<{ text: string; isError?: boolean; json: any }> {
  const res = await fetch(`${HUB}/mcp/whoop`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${hubToken}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }),
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { result: { content: { text: string }[]; isError?: boolean } };
  const text = body.result.content[0]!.text;
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { text, isError: body.result.isError, json };
}

async function linkWhoop(): Promise<void> {
  const post = await fetch(`${HUB}/integrations/whoop/connect`, {
    method: "POST", redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ password: PASSWORD, action: "connect" }).toString(),
  });
  assert.equal(post.status, 302);
  const location = new URL(post.headers.get("location")!);
  const cookie = post.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  mock.issuedCode = `code-${Date.now()}`;
  const cb = await fetch(
    `${HUB}/integrations/whoop/callback?code=${mock.issuedCode}&state=${location.searchParams.get("state")}`,
    { headers: { Cookie: cookie } },
  );
  const html = await cb.text();
  assert.equal(cb.status, 200, html);
  assert.match(html, /linked to WHOOP as Test/);
}

// ---------- tests ----------

test("hub sign-in works and WHOOP tools are listed", async () => {
  hubToken = await hubSignIn();
  const res = await fetch(`${HUB}/mcp/whoop`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json", Authorization: `Bearer ${hubToken}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  const names = ((await res.json()) as { result: { tools: { name: string; annotations: { readOnlyHint: boolean } }[] } }).result.tools;
  assert.deepEqual(
    names.map((t) => t.name).sort(),
    ["whoop_cycles", "whoop_daily_summary", "whoop_profile", "whoop_recovery", "whoop_sleep", "whoop_status", "whoop_workouts"],
  );
  assert.ok(names.every((t) => t.annotations.readOnlyHint));
});

test("before linking, tools explain how to link", async () => {
  const r = await call("whoop_recovery");
  assert.equal(r.isError, true);
  assert.match(r.text, /isn't linked yet.*\/integrations\/whoop\/connect/);
  const s = await call("whoop_status");
  assert.equal(s.json.linked, false);
});

test("link page needs the owner password and a matching state", async () => {
  const get = await fetch(`${HUB}/integrations/whoop/connect`);
  assert.equal(get.status, 200);
  assert.match(await get.text(), /integrations\/whoop\/callback/);

  const wrong = await fetch(`${HUB}/integrations/whoop/connect`, {
    method: "POST", redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ password: "nope", action: "connect" }).toString(),
  });
  assert.equal(wrong.status, 401);

  const ok = await fetch(`${HUB}/integrations/whoop/connect`, {
    method: "POST", redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ password: PASSWORD, action: "connect" }).toString(),
  });
  assert.equal(ok.status, 302);
  const loc = new URL(ok.headers.get("location")!);
  assert.equal(loc.origin + loc.pathname, `http://127.0.0.1:${mockPort}/oauth/oauth2/auth`);
  assert.equal(loc.searchParams.get("client_id"), CLIENT_ID);
  assert.equal(loc.searchParams.get("redirect_uri"), `${HUB}/integrations/whoop/callback`);
  assert.equal(
    loc.searchParams.get("scope"),
    "offline read:profile read:body_measurement read:cycles read:recovery read:sleep read:workout",
  );
  assert.ok((loc.searchParams.get("state") ?? "").length >= 8);

  // Right state but no cookie from this browser: refused.
  mock.issuedCode = "code-x";
  const noCookie = await fetch(`${HUB}/integrations/whoop/callback?code=code-x&state=${loc.searchParams.get("state")}`);
  assert.equal(noCookie.status, 400);
  const other = await fetch(`${HUB}/integrations/whoop/unknown`);
  assert.equal(other.status, 404);
});

test("linking stores tokens and tools return data", async () => {
  await linkWhoop();
  const status = await call("whoop_status");
  assert.equal(status.json.linked, true);
  assert.deepEqual(status.json.missing_scopes, []);

  const profile = await call("whoop_profile");
  assert.equal(profile.json.profile.first_name, "Test");
  assert.equal(profile.json.body.height_cm, 180.5);
  assert.equal(profile.json.body.weight_kg, 81.3);

  const rec = await call("whoop_recovery");
  assert.equal(rec.isError, undefined, rec.text);
  assert.ok(rec.json.recoveries.length >= 7);
  assert.equal(rec.json.recoveries[0].score_state, "PENDING_SCORE");
  assert.equal(rec.json.recoveries[1].hrv_rmssd_ms, 61.2);

  const sl = await call("whoop_sleep", { include_naps: false });
  assert.ok(sl.json.sleeps.every((s: any) => !s.nap));
  const one = sl.json.sleeps[0];
  assert.equal(one.asleep_hours, 7.5);
  assert.equal(one.deep_hours, 1.5);
  assert.equal(one.sleep_needed_hours, 8.17);
  assert.match(one.start, /\+02:00$/);

  const cy = await call("whoop_cycles");
  assert.equal(cy.json.cycles[0].end, "ongoing");
  assert.equal(cy.json.cycles[1].calories_kcal, 2390);
});

test("paging goes past 25 records and hands back next_token", async () => {
  const from = new Date(NOW - 30 * DAY_MS).toISOString();
  const w = await call("whoop_workouts", { from, limit: 40 });
  assert.equal(w.json.workouts.length, 40);
  assert.ok(w.json.next_token, "expected more workouts");
  assert.ok(mock.maxLimitSeen <= 25);
  const rest = await call("whoop_workouts", { from, limit: 200, next_token: w.json.next_token });
  assert.equal(rest.json.next_token, undefined);
  const ids = new Set([...w.json.workouts, ...rest.json.workouts].map((x: any) => x.id));
  assert.equal(ids.size, w.json.workouts.length + rest.json.workouts.length);

  const bjj = await call("whoop_workouts", { sport: "jiu", limit: 200 });
  assert.ok(bjj.json.workouts.length > 0 && bjj.json.workouts.every((x: any) => x.sport === "jiu jitsu"));
  assert.equal(bjj.json.workouts[0].minutes_in_zone.zone_2, 30);
});

test("daily summary joins recovery, sleep, strain and workouts", async () => {
  const d = await call("whoop_daily_summary", { from: new Date(NOW - 10 * DAY_MS).toISOString().slice(0, 10) });
  assert.equal(d.isError, undefined, d.text);
  assert.ok(d.json.days.length >= 10);
  const day = d.json.days.find((x: any) => x.recovery_percent !== undefined);
  assert.ok(day.sleep.asleep_hours > 0 && day.day_strain > 0);
  assert.ok(d.json.days.some((x: any) => x.workouts?.length));
  assert.match(day.day, /^\d{4}-\d{2}-\d{2}$/);
});

test("a 401 from WHOOP triggers one refresh and a retry; rotated tokens keep working", async () => {
  const before = mock.refreshCalls;
  mock.access.clear(); // WHOOP forgets the access token, refresh token still valid
  const r = await call("whoop_cycles");
  assert.equal(r.isError, undefined, r.text);
  assert.equal(mock.refreshCalls, before + 1);
  const again = await call("whoop_cycles");
  assert.equal(again.isError, undefined);
  assert.equal(mock.refreshCalls, before + 1);
});

test("concurrent calls with an expiring token refresh only once", async () => {
  // Next tokens expire in 60 s, inside the 2-minute margin, so the following call must refresh.
  mock.nextExpiresIn = 60;
  mock.access.clear();
  await call("whoop_cycles"); // 401 -> refresh -> token valid for only 60 s
  mock.nextExpiresIn = 3600;
  const before = mock.refreshCalls;
  const results = await Promise.all(Array.from({ length: 6 }, () => call("whoop_recovery")));
  for (const r of results) assert.equal(r.isError, undefined, r.text);
  assert.equal(mock.refreshCalls, before + 1);
});

test("a dead refresh token unlinks and asks to link again", async () => {
  mock.refresh = "something-else"; // WHOOP no longer accepts ours
  mock.access.clear();
  const r = await call("whoop_sleep");
  assert.equal(r.isError, true);
  assert.match(r.text, /no longer accepts the saved link/);
  const s = await call("whoop_status");
  assert.equal(s.json.linked, false);
  assert.match(JSON.stringify(s.json.last_auth_error), /invalid_grant/);
});

test("unlinking revokes access at WHOOP", async () => {
  await linkWhoop();
  const res = await fetch(`${HUB}/integrations/whoop/connect`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ password: PASSWORD, action: "disconnect" }).toString(),
  });
  assert.equal(res.status, 200);
  assert.ok(mock.revoked);
  assert.equal((await call("whoop_status")).json.linked, false);
});
