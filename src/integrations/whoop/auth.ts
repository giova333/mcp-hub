/**
 * Linking the hub to your WHOOP account with WHOOP's OAuth 2.0, and keeping the tokens fresh.
 *
 * - /integrations/whoop/connect asks for OWNER_PASSWORD, then sends you to WHOOP to approve access.
 * - /integrations/whoop/callback is the redirect URL you register in the WHOOP Developer Dashboard.
 * - Tokens live in D1 (kv_state, namespace "whoop"), encrypted with a key derived from
 *   WHOOP_CLIENT_SECRET, so a copy of the database alone doesn't expose them.
 * - WHOOP rotates refresh tokens: each refresh invalidates the previous one. A short lock in
 *   D1 makes sure only one request refreshes at a time.
 */
import type { Env, IntegrationContext } from "../../types";
import { errorMessage, escapeHtml, nowSec, safeEqual } from "../../util";
import {
  DEFAULT_API_BASE, DEFAULT_OAUTH_BASE, WHOOP_SCOPES, WhoopApi, WhoopGrantError, tokenRequest, type TokenResponse,
} from "./api";

/** Secrets and settings of this integration, on top of the hub's Env. */
export interface WhoopEnv extends Env {
  WHOOP_CLIENT_ID?: string;
  WHOOP_CLIENT_SECRET?: string;
  /** Only for local testing against a mock. */
  WHOOP_API_BASE?: string;
  WHOOP_OAUTH_BASE?: string;
}

export function whoopEnv(env: Env): WhoopEnv {
  return env as WhoopEnv;
}

export function apiBase(ctx: IntegrationContext): string {
  return whoopEnv(ctx.env).WHOOP_API_BASE || DEFAULT_API_BASE;
}

function oauthBase(ctx: IntegrationContext): string {
  return whoopEnv(ctx.env).WHOOP_OAUTH_BASE || DEFAULT_OAUTH_BASE;
}

function clientCredentials(ctx: IntegrationContext): { client_id: string; client_secret: string } {
  const env = whoopEnv(ctx.env);
  if (!env.WHOOP_CLIENT_ID || !env.WHOOP_CLIENT_SECRET) {
    throw new Error("WHOOP_CLIENT_ID and WHOOP_CLIENT_SECRET are not set on the server.");
  }
  return { client_id: env.WHOOP_CLIENT_ID, client_secret: env.WHOOP_CLIENT_SECRET };
}

const ROUTE_PREFIX = "/integrations/whoop";

export function connectPageUrl(ctx: IntegrationContext): string {
  return ctx.publicOrigin ? `${ctx.publicOrigin}${ROUTE_PREFIX}/connect` : `<your hub address>${ROUTE_PREFIX}/connect`;
}

/** The tools can't run until the owner links a WHOOP account. */
export class WhoopNotConnectedError extends Error {
  constructor(ctx: IntegrationContext, reason?: string) {
    super(
      `WHOOP isn't linked yet${reason ? ` (${reason})` : ""}. The owner of this hub opens ${connectPageUrl(ctx)} ` +
        "in a browser, enters the hub password and approves access on WHOOP's page.",
    );
  }
}

// ---------- token storage ----------

export interface Tokens {
  access_token: string;
  refresh_token?: string;
  /** Unix seconds. */
  expires_at: number;
  scope?: string;
  connected_at: number;
  refreshed_at: number;
  whoop_user_id?: number;
}

interface Sealed {
  v: 1;
  iv: string;
  data: string;
}

const TOKENS_KEY = "tokens";
const LOCK_KEY = "refresh_lock";
const LOCK_TTL = 30;
const EXPIRY_MARGIN = 120;

function b64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

function unb64(text: string): Uint8Array {
  return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
}

async function sealingKey(ctx: IntegrationContext): Promise<CryptoKey> {
  const { client_secret } = clientCredentials(ctx);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`mcp-hub/whoop/tokens/v1:${client_secret}`));
  return crypto.subtle.importKey("raw", digest, "AES-GCM", false, ["encrypt", "decrypt"]);
}

async function seal(ctx: IntegrationContext, tokens: Tokens): Promise<Sealed> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    await sealingKey(ctx),
    new TextEncoder().encode(JSON.stringify(tokens)),
  );
  return { v: 1, iv: b64(iv), data: b64(new Uint8Array(data)) };
}

async function unseal(ctx: IntegrationContext, sealed: Sealed): Promise<Tokens | undefined> {
  try {
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: unb64(sealed.iv) },
      await sealingKey(ctx),
      unb64(sealed.data),
    );
    return JSON.parse(new TextDecoder().decode(plain)) as Tokens;
  } catch {
    // Most likely WHOOP_CLIENT_SECRET changed. The old tokens belong to the old secret anyway.
    return undefined;
  }
}

export async function loadTokens(ctx: IntegrationContext): Promise<Tokens | undefined> {
  const sealed = await ctx.state.get<Sealed>(TOKENS_KEY);
  return sealed ? unseal(ctx, sealed) : undefined;
}

async function saveTokens(ctx: IntegrationContext, tokens: Tokens): Promise<void> {
  await ctx.state.set(TOKENS_KEY, await seal(ctx, tokens));
}

export async function forgetTokens(ctx: IntegrationContext): Promise<void> {
  await ctx.state.delete(TOKENS_KEY);
}

function fromResponse(r: TokenResponse, previous?: Tokens): Tokens {
  const now = nowSec();
  return {
    access_token: r.access_token,
    // WHOOP rotates refresh tokens; keep the old one only if a response ever omits it.
    refresh_token: r.refresh_token ?? previous?.refresh_token,
    expires_at: now + (typeof r.expires_in === "number" && r.expires_in > 0 ? r.expires_in : 3600),
    scope: r.scope ?? previous?.scope,
    connected_at: previous?.connected_at ?? now,
    refreshed_at: now,
    whoop_user_id: previous?.whoop_user_id,
  };
}

// ---------- refresh with a lock ----------

async function tryLock(ctx: IntegrationContext): Promise<string | undefined> {
  const id = crypto.randomUUID();
  const now = nowSec();
  const res = await ctx.db
    .prepare(
      `INSERT INTO kv_state (ns, key, value, updated_at) VALUES ('whoop', ?1, ?2, ?3)
       ON CONFLICT(ns, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
       WHERE kv_state.updated_at < ?4`,
    )
    .bind(LOCK_KEY, JSON.stringify(id), now, now - LOCK_TTL)
    .run();
  return (res.meta?.changes ?? 0) > 0 ? id : undefined;
}

async function releaseLock(ctx: IntegrationContext, id: string): Promise<void> {
  await ctx.db
    .prepare("DELETE FROM kv_state WHERE ns = 'whoop' AND key = ?1 AND value = ?2")
    .bind(LOCK_KEY, JSON.stringify(id))
    .run();
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Exchanges the refresh token. Must be called while holding the lock. */
async function refreshNow(ctx: IntegrationContext, tokens: Tokens): Promise<Tokens> {
  if (!tokens.refresh_token) {
    await forgetTokens(ctx);
    throw new WhoopNotConnectedError(ctx, "the saved link has no refresh token; link again");
  }
  try {
    const r = await tokenRequest(oauthBase(ctx), {
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
      ...clientCredentials(ctx),
      scope: "offline",
    });
    const fresh = fromResponse(r, tokens);
    await saveTokens(ctx, fresh);
    await ctx.state.delete("auth_error");
    return fresh;
  } catch (e) {
    await ctx.state.set("auth_error", { at: new Date().toISOString(), message: errorMessage(e) });
    if (e instanceof WhoopGrantError && e.code === "invalid_grant") {
      // The refresh token is dead (revoked, expired or already used). Only a new link helps.
      await forgetTokens(ctx);
      throw new WhoopNotConnectedError(ctx, "WHOOP no longer accepts the saved link");
    }
    throw e;
  }
}

/**
 * Returns a usable access token, refreshing it first when it is about to expire.
 * `rejected` is a token WHOOP just answered 401 to: refresh even if it looks unexpired.
 */
export async function accessToken(ctx: IntegrationContext, rejected?: string): Promise<string> {
  let tokens = await loadTokens(ctx);
  if (!tokens) throw new WhoopNotConnectedError(ctx);
  const needsRefresh = (t: Tokens) =>
    t.expires_at - EXPIRY_MARGIN <= nowSec() || (rejected !== undefined && t.access_token === rejected);
  if (!needsRefresh(tokens)) return tokens.access_token;

  for (let attempt = 0; attempt < 40; attempt++) {
    const lock = await tryLock(ctx);
    if (lock) {
      try {
        tokens = await loadTokens(ctx); // another request may have refreshed meanwhile
        if (!tokens) throw new WhoopNotConnectedError(ctx);
        if (!needsRefresh(tokens)) return tokens.access_token;
        return (await refreshNow(ctx, tokens)).access_token;
      } finally {
        await releaseLock(ctx, lock);
      }
    }
    await sleep(250);
    tokens = await loadTokens(ctx);
    if (!tokens) throw new WhoopNotConnectedError(ctx);
    if (!needsRefresh(tokens)) return tokens.access_token;
  }
  throw new Error("Another request is refreshing the WHOOP token. Try again in a few seconds.");
}

/** Runs `fn` with a fresh token, and once more after a refresh if WHOOP answers 401. */
export async function withApi<T>(ctx: IntegrationContext, fn: (api: WhoopApi) => Promise<T>): Promise<T> {
  const token = await accessToken(ctx);
  try {
    return await fn(new WhoopApi(token, apiBase(ctx)));
  } catch (e) {
    if ((e as { status?: number }).status !== 401) throw e;
    const again = await accessToken(ctx, token);
    return fn(new WhoopApi(again, apiBase(ctx)));
  }
}

/**
 * Cron step: refresh once a day even when the tools aren't used, so the refresh token
 * never ages out. At most one WHOOP call, and only when it is due.
 */
export async function keepAlive(ctx: IntegrationContext): Promise<string> {
  const tokens = await loadTokens(ctx);
  if (!tokens) return "not linked";
  if (nowSec() - tokens.refreshed_at < 20 * 3600) return "token fresh";
  const lock = await tryLock(ctx);
  if (!lock) return "refresh in progress elsewhere";
  try {
    const current = await loadTokens(ctx);
    if (!current || nowSec() - current.refreshed_at < 20 * 3600) return "token fresh";
    await refreshNow(ctx, current);
    return "token refreshed";
  } finally {
    await releaseLock(ctx, lock);
  }
}

// ---------- browser pages ----------

const MAX_FAILURES_PER_HOUR = 10;
const STATE_TTL = 600;
const STATE_COOKIE = "whoop_oauth_state";

interface PendingAuth {
  state: string;
  redirect_uri: string;
  created_at: number;
}

function htmlHeaders(extra?: Record<string, string>): Headers {
  const h = new Headers(extra);
  h.set("Content-Type", "text/html; charset=utf-8");
  h.set("X-Frame-Options", "DENY");
  // form-action covers the redirect after a POST, so it must allow WHOOP's sign-in pages.
  h.set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https: http://localhost:* http://127.0.0.1:*; frame-ancestors 'none'");
  h.set("Referrer-Policy", "no-referrer");
  h.set("Cache-Control", "no-store");
  return h;
}

function html(title: string, body: string, status = 200, headers?: Headers): Response {
  const page = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
body{font:16px/1.5 system-ui,sans-serif;max-width:30rem;margin:3rem auto;padding:0 1rem;color:#222}
input[type=password]{width:100%;padding:.6rem;font-size:1rem;box-sizing:border-box;margin:.5rem 0 1rem}
button{padding:.6rem 1.2rem;font-size:1rem;margin:0 .5rem .5rem 0}
.err{color:#b00020}.ok{color:#1b5e20}
</style></head><body><h1>${escapeHtml(title)}</h1>${body}</body></html>`;
  return new Response(page, { status, headers: headers ?? htmlHeaders() });
}

function redirectUri(request: Request, ctx: IntegrationContext): string {
  const origin = ctx.env.PUBLIC_URL ? new URL(ctx.env.PUBLIC_URL).origin : new URL(request.url).origin;
  return `${origin}${ROUTE_PREFIX}/callback`;
}

function randomState(): string {
  return [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function readCookie(request: Request, name: string): string | undefined {
  for (const part of (request.headers.get("Cookie") ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return undefined;
}

async function connectPage(request: Request, ctx: IntegrationContext, error?: string): Promise<Response> {
  const tokens = await loadTokens(ctx);
  const status = tokens
    ? `<p class="ok">WHOOP is linked (since ${escapeHtml(new Date(tokens.connected_at * 1000).toISOString().slice(0, 10))}).</p>`
    : "<p>WHOOP is not linked yet.</p>";
  const body = `${status}
<p>After you enter the hub password you go to WHOOP's own page to approve read access.
WHOOP will send you back to <strong>${escapeHtml(redirectUri(request, ctx))}</strong>; this exact address must be
listed as a Redirect URL of your app in the WHOOP Developer Dashboard.</p>
${error ? `<p class="err">${escapeHtml(error)}</p>` : ""}
<form method="post">
<label>Hub owner password<input type="password" name="password" autocomplete="current-password" autofocus></label>
<button name="action" value="connect">${tokens ? "Link again" : "Link WHOOP"}</button>
${tokens ? '<button name="action" value="disconnect">Unlink WHOOP</button>' : ""}
</form>`;
  return html("WHOOP for your MCP Hub", body, error ? 401 : 200);
}

async function failuresThisHour(ctx: IntegrationContext): Promise<{ key: string; count: number }> {
  // Same counter as the hub's own sign-in page, so both share one budget of wrong guesses.
  const key = `login_failures:${Math.floor(Date.now() / 3_600_000)}`;
  return { key, count: Number((await ctx.env.OAUTH_KV.get(key)) ?? "0") };
}

async function handleConnectPost(request: Request, ctx: IntegrationContext): Promise<Response> {
  if (!ctx.env.OWNER_PASSWORD) return html("Not set up", "<p>OWNER_PASSWORD is not set on the server.</p>", 500);
  const { key, count } = await failuresThisHour(ctx);
  if (count >= MAX_FAILURES_PER_HOUR) return html("Too many attempts", "<p>Too many wrong passwords. Try again in an hour.</p>", 429);

  const form = await request.formData();
  const password = String(form.get("password") ?? "");
  if (!(await safeEqual(password, ctx.env.OWNER_PASSWORD))) {
    await ctx.env.OAUTH_KV.put(key, String(count + 1), { expirationTtl: 3600 });
    return connectPage(request, ctx, "Wrong password.");
  }

  if (form.get("action") === "disconnect") {
    const tokens = await loadTokens(ctx);
    let note = "";
    if (tokens) {
      try {
        await withApi(ctx, (api) => api.revokeAccess());
      } catch (e) {
        note = ` WHOOP didn't confirm the revocation (${errorMessage(e)}); you can also remove the app's access in the WHOOP app.`;
      }
    }
    await forgetTokens(ctx);
    return html("WHOOP unlinked", `<p class="ok">The hub no longer holds WHOOP tokens.${escapeHtml(note)}</p>`);
  }

  const { client_id } = clientCredentials(ctx);
  const pending: PendingAuth = { state: randomState(), redirect_uri: redirectUri(request, ctx), created_at: nowSec() };
  await ctx.state.set("pending_auth", pending);
  const auth = new URL(oauthBase(ctx).replace(/\/$/, "") + "/auth");
  auth.searchParams.set("response_type", "code");
  auth.searchParams.set("client_id", client_id);
  auth.searchParams.set("redirect_uri", pending.redirect_uri);
  auth.searchParams.set("scope", WHOOP_SCOPES.join(" "));
  auth.searchParams.set("state", pending.state);
  const headers = new Headers({ Location: auth.toString(), "Cache-Control": "no-store" });
  headers.append(
    "Set-Cookie",
    `${STATE_COOKIE}=${pending.state}; Max-Age=${STATE_TTL}; Path=${ROUTE_PREFIX}; HttpOnly; Secure; SameSite=Lax`,
  );
  return new Response(null, { status: 302, headers });
}

async function handleCallback(request: Request, ctx: IntegrationContext): Promise<Response> {
  const url = new URL(request.url);
  const state = url.searchParams.get("state") ?? "";
  const pending = await ctx.state.get<PendingAuth>("pending_auth");
  const cookie = readCookie(request, STATE_COOKIE);
  const clearCookie = htmlHeaders();
  clearCookie.append("Set-Cookie", `${STATE_COOKIE}=; Max-Age=0; Path=${ROUTE_PREFIX}; HttpOnly; Secure; SameSite=Lax`);

  const valid =
    pending && state && cookie &&
    (await safeEqual(state, pending.state)) && (await safeEqual(cookie, pending.state)) &&
    nowSec() - pending.created_at <= STATE_TTL;
  if (!valid) {
    return html(
      "Link expired",
      `<p class="err">This approval doesn't match a link you started in this browser in the last 10 minutes.</p>
<p><a href="${ROUTE_PREFIX}/connect">Start again</a></p>`,
      400,
      clearCookie,
    );
  }
  await ctx.state.delete("pending_auth"); // one use only

  const error = url.searchParams.get("error");
  if (error) {
    const description = url.searchParams.get("error_description") ?? "";
    return html("WHOOP didn't link", `<p class="err">WHOOP answered: ${escapeHtml(error)} ${escapeHtml(description)}</p>`, 400, clearCookie);
  }
  const code = url.searchParams.get("code");
  if (!code) return html("WHOOP didn't link", '<p class="err">WHOOP sent no authorization code.</p>', 400, clearCookie);

  try {
    const r = await tokenRequest(oauthBase(ctx), {
      grant_type: "authorization_code",
      code,
      redirect_uri: pending.redirect_uri,
      ...clientCredentials(ctx),
    });
    const tokens = fromResponse(r);
    tokens.connected_at = nowSec();
    await saveTokens(ctx, tokens);
    await ctx.state.delete("auth_error");
    let who = "";
    try {
      const profile = await new WhoopApi(tokens.access_token, apiBase(ctx)).profile();
      tokens.whoop_user_id = profile.user_id;
      await saveTokens(ctx, tokens);
      if (profile.first_name) who = ` as ${profile.first_name}`;
    } catch {
      // read:profile may not be granted; the link still works for the other scopes.
    }
    const missing = WHOOP_SCOPES.filter((s) => !(tokens.scope ?? WHOOP_SCOPES.join(" ")).split(" ").includes(s));
    return html(
      "WHOOP linked",
      `<p class="ok">The hub is linked to WHOOP${escapeHtml(who)}. You can close this tab and ask Claude about your recovery, sleep, strain and workouts.</p>
${missing.length ? `<p class="err">WHOOP didn't grant: ${escapeHtml(missing.join(", "))}. Enable these scopes for your app in the WHOOP Developer Dashboard and link again.</p>` : ""}
${tokens.refresh_token ? "" : '<p class="err">WHOOP sent no refresh token, so the link stops working in about an hour. Make sure the app allows the "offline" scope, then link again.</p>'}`,
      200,
      clearCookie,
    );
  } catch (e) {
    return html("WHOOP didn't link", `<p class="err">${escapeHtml(errorMessage(e))}</p>`, 502, clearCookie);
  }
}

/** Serves /integrations/whoop/<subpath>. These pages are outside the hub's OAuth, so they check the owner password themselves. */
export async function routes(request: Request, ctx: IntegrationContext, subpath: string): Promise<Response | undefined> {
  if (subpath === "/connect") {
    if (request.method === "GET") return connectPage(request, ctx);
    if (request.method === "POST") return handleConnectPost(request, ctx);
    return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET, POST" } });
  }
  if (subpath === "/callback" && request.method === "GET") return handleCallback(request, ctx);
  return undefined;
}
