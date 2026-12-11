/**
 * End-to-end test of the Telegram integration: runs the real Worker locally (wrangler dev, local
 * D1, KV and Durable Object) with TELEGRAM_FAKE_API=1, which swaps Telegram's network for an
 * in-memory fake that answers in Telegram's own shapes (src/integrations/telegram/fake.ts) while
 * still loading mtcute and its WebAssembly crypto. Signs in to the connector and calls every
 * telegram_* tool over MCP: chat list, reading by id, @username and title, paging, mark as read,
 * search, sending a reply. Before that, links the account on the login page by phone code and by
 * QR code, both with a two-step password checked by real SRP math.
 *
 * Run: npm test   (needs `npm install` first; takes about 20 seconds)
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createHash, randomBytes } from "node:crypto";

const ROOT = resolve(import.meta.dirname, "..");
const HUB_PORT = 8797;
const HUB = `http://127.0.0.1:${HUB_PORT}`;
const PASSWORD = "test-owner-password";
const TEAM_ID = -1000000000300;

let hub: ChildProcess;
let workDir = "";
let hubLog = "";
let token = "";

async function waitFor(fn: () => boolean, ms: number, what: string) {
  const until = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > until) throw new Error(`Timed out waiting for ${what}.\n${hubLog.slice(-3000)}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

before(async () => {
  workDir = mkdtempSync(join(tmpdir(), "mcp-hub-telegram-test-"));
  const config = readFileSync(join(ROOT, "wrangler.jsonc"), "utf8")
    .replace(/"main":\s*"src\/index.ts"/, `"main": ${JSON.stringify(join(ROOT, "src/index.ts"))}`)
    .replace(/"migrations_dir":\s*"migrations"/, `"migrations_dir": ${JSON.stringify(join(ROOT, "migrations"))}`)
    .replace(/"\$schema":[^\n]*\n/, "");
  const configPath = join(workDir, "wrangler.jsonc");
  writeFileSync(configPath, config);
  const persist = join(workDir, "state");
  const env = { ...process.env, NO_PROXY: "127.0.0.1,localhost", WRANGLER_SEND_METRICS: "false", CI: "1" };
  const wrangler = join(ROOT, "node_modules/.bin/wrangler");
  execFileSync(wrangler, ["d1", "migrations", "apply", "mcp-hub", "--local", "-c", configPath, "--persist-to", persist], { env, stdio: "pipe" });

  const vars = { OWNER_PASSWORD: PASSWORD, TELEGRAM_FAKE_API: "1" };
  const args = ["dev", "-c", configPath, "--local", "--ip", "127.0.0.1", "--port", String(HUB_PORT), "--persist-to", persist,
    "--show-interactive-dev-session=false", ...Object.entries(vars).flatMap(([k, v]) => ["--var", `${k}:${v}`])];
  hub = spawn(wrangler, args, { env, stdio: ["ignore", "pipe", "pipe"] });
  hub.stdout!.on("data", (d) => (hubLog += d));
  hub.stderr!.on("data", (d) => (hubLog += d));
  await waitFor(() => /Ready on/.test(hubLog), 60_000, "wrangler dev");
});

after(() => {
  hub?.kill("SIGTERM");
  if (workDir) rmSync(workDir, { recursive: true, force: true });
});

// ---------- helpers ----------

async function signIn(): Promise<string> {
  const resource = `${HUB}/mcp/telegram`;
  const redirect = "http://127.0.0.1:9/callback";
  const reg = await fetch(`${HUB}/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "test telegram", redirect_uris: [redirect], token_endpoint_auth_method: "none" }),
  });
  assert.equal(reg.status, 201, await reg.clone().text());
  const { client_id } = (await reg.json()) as { client_id: string };
  const verifier = randomBytes(32).toString("base64url");
  const authUrl = new URL(`${HUB}/authorize`);
  for (const [k, v] of Object.entries({
    response_type: "code", client_id, redirect_uri: redirect, state: "abcdefgh", resource,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
  })) authUrl.searchParams.set(k, v);
  const consent = await fetch(authUrl, { redirect: "manual" });
  const html = await consent.text();
  assert.equal(consent.status, 200, html.slice(0, 500));
  assert.match(html, /access to your Telegram data/);
  const handle = /name="handle" value="([^"]+)"/.exec(html)![1]!;
  const approve = await fetch(authUrl, {
    method: "POST", redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: consent.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ") },
    body: new URLSearchParams({ handle, password: PASSWORD, decision: "approve" }).toString(),
  });
  assert.equal(approve.status, 302, await approve.clone().text());
  const code = new URL(approve.headers.get("location")!).searchParams.get("code")!;
  const tok = await fetch(`${HUB}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirect, client_id, code_verifier: verifier, resource }).toString(),
  });
  assert.equal(tok.status, 200, await tok.clone().text());
  return ((await tok.json()) as { access_token: string }).access_token;
}

let rpcId = 0;
async function rpc(method: string, params: Record<string, unknown> = {}) {
  const res = await fetch(`${HUB}/mcp/telegram`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
  });
  assert.equal(res.status, 200, await res.clone().text());
  return ((await res.json()) as { result: any }).result;
}

/** Calls a tool; returns parsed JSON, or the error text when the tool failed. */
async function tool(name: string, args: Record<string, unknown> = {}): Promise<any> {
  const result = await rpc("tools/call", { name: `telegram_${name}`, arguments: args });
  const text = result.content[0].text as string;
  if (result.isError) return { error: text };
  return JSON.parse(text);
}

// ---------- login page helpers ----------

const LOGIN = `${HUB}/integrations/telegram/login`;

/** Enters the hub password on the login page; returns the login cookie. */
async function openLogin(): Promise<string> {
  const res = await fetch(LOGIN, {
    method: "POST",
    redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ password: PASSWORD }).toString(),
  });
  assert.equal(res.status, 200, await res.clone().text());
  const html = await res.text();
  assert.match(html, /Settings → Devices → Link Desktop Device/);
  const csp = res.headers.get("content-security-policy")!;
  const nonce = /script-src 'nonce-([0-9a-f]+)'/.exec(csp)![1]!;
  assert.match(html, new RegExp(`<script nonce="${nonce}">`));
  const cookie = res.headers.getSetCookie().find((c) => c.startsWith("tg_login="))!;
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Strict/);
  return cookie.split(";")[0]!;
}

async function loginStep(cookie: string, action: string, data: Record<string, string> = {}, origin?: string): Promise<any> {
  const res = await fetch(`${LOGIN}/step`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie, ...(origin ? { Origin: origin } : {}) },
    body: JSON.stringify({ action, ...data }),
  });
  return { status: res.status, ...((await res.json()) as object) };
}

// ---------- tests ----------

test("the Telegram connector signs in and lists its tools", async () => {
  token = await signIn();
  const list = await rpc("tools/list");
  const names = list.tools.map((t: { name: string }) => t.name).sort();
  assert.deepEqual(names, [
    "telegram_list_chats", "telegram_read_messages", "telegram_search_messages", "telegram_send_message", "telegram_status",
  ]);
  const send = list.tools.find((t: { name: string }) => t.name === "telegram_send_message");
  assert.equal(send.annotations.readOnlyHint, false);
  const init = await rpc("initialize", { protocolVersion: "2025-06-18" });
  assert.equal(init.serverInfo.name, "mcp-hub-telegram");
  assert.doesNotMatch(init.instructions, /All tools are read-only/);
});

test("before linking, the tools point to the login page", async () => {
  const s = await tool("status");
  assert.match(s.error, /Telegram isn't linked yet/);
  assert.match(s.error, /\/integrations\/telegram\/login/);
  assert.match(s.error, /Link Desktop Device/);
});

test("the login page needs the owner password, its cookie and the same origin", async () => {
  const get = await fetch(LOGIN);
  assert.equal(get.status, 200);
  const html = await get.text();
  assert.match(html, /No Telegram account is linked yet/);
  assert.match(html, /Hub owner password/);
  assert.equal(get.headers.get("x-frame-options"), "DENY");
  assert.equal(get.headers.get("cache-control"), "no-store");

  const wrong = await fetch(LOGIN, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ password: "nope" }).toString(),
  });
  assert.equal(wrong.status, 401);
  assert.match(await wrong.text(), /Wrong password/);
  assert.equal(wrong.headers.getSetCookie().length, 0);

  assert.equal((await loginStep("", "qr")).status, 401);
  assert.equal((await loginStep(`tg_login=${"0".repeat(64)}`, "qr")).expired, true);
  const cookie = await openLogin();
  assert.equal((await loginStep(cookie, "view", {}, "https://evil.example")).status, 403);
  const view = await loginStep(cookie, "view");
  assert.equal(view.stage, "start");
  assert.equal(view.linked.linked, false);
  // A new password entry replaces the earlier login session.
  await openLogin();
  assert.equal((await loginStep(cookie, "view")).expired, true);
});

test("phone login: code, then the two-step password", async () => {
  const cookie = await openLogin();
  assert.match((await loginStep(cookie, "phone", { phone: "12" })).error, /international format/);
  const sent = await loginStep(cookie, "phone", { phone: "+380 50 123 45 67" });
  assert.equal(sent.stage, "code");
  assert.equal(sent.code_sent_to, "your Telegram app");
  const badCode = await loginStep(cookie, "code", { code: "00000" });
  assert.equal(badCode.stage, "code");
  assert.match(badCode.error, /Wrong code/);
  const pw = await loginStep(cookie, "code", { code: "12345" });
  assert.equal(pw.stage, "password");
  assert.equal(pw.hint, "the usual one");
  const badPw = await loginStep(cookie, "password", { password: "wrong" });
  assert.equal(badPw.stage, "password");
  assert.match(badPw.error, /Wrong two-step verification password/);
  const done = await loginStep(cookie, "password", { password: "hunter2" });
  assert.equal(done.stage, "done", JSON.stringify(done));
  assert.equal(done.account, "Test Owner (@owner)");
  assert.equal(done.linked.via, "login page");
  assert.equal(done.linked.account, "Test Owner (@owner)");
  const page = await (await fetch(LOGIN)).text();
  assert.match(page, /Linked to Test Owner \(@owner\) \(via login page\)/);
});

test("QR login: the code renders, and after the scan asks for the two-step password", async () => {
  const cookie = await openLogin();
  const qr = await loginStep(cookie, "qr");
  assert.equal(qr.stage, "qr", JSON.stringify(qr));
  assert.match(qr.qr_svg, /^<svg [^>]*viewBox="0 0 \d+ \d+"/);
  assert.match(qr.qr_svg, /<path d="M/);
  assert.ok(qr.qr_expires_in > 20 && qr.qr_expires_in <= 30);
  await new Promise((r) => setTimeout(r, 600)); // the fake "scans" 300 ms after showing the code
  const pw = await loginStep(cookie, "poll");
  assert.equal(pw.stage, "password", JSON.stringify(pw));
  const done = await loginStep(cookie, "password", { password: "hunter2" });
  assert.equal(done.stage, "done");
  assert.equal(done.account, "Test Owner (@owner)");
});

test("status shows the signed-in account", async () => {
  const s = await tool("status");
  assert.deepEqual(s, { connected: true, account: { name: "Test Owner", username: "@owner" }, linked_via: "login page" });
});

test("list_chats shows chats with ids, types, unread counts and last messages", async () => {
  const r = await tool("list_chats");
  const byTitle = Object.fromEntries(r.chats.map((c: any) => [c.title, c]));
  assert.equal(byTitle["Анна Петренко"].id, 100);
  assert.equal(byTitle["Анна Петренко"].type, "user");
  assert.equal(byTitle["Анна Петренко"].username, "@anna_p");
  assert.ok(byTitle["Анна Петренко"].unread > 0);
  assert.equal(byTitle["Анна Петренко"].last_message.text, "Ты приедешь в субботу?");
  assert.equal(byTitle["Семья"].id, -200);
  assert.equal(byTitle["Семья"].type, "group");
  assert.equal(byTitle["Synplice team"].id, TEAM_ID);
  assert.equal(byTitle["Synplice team"].type, "supergroup");
  assert.equal(byTitle["Synplice team"].last_message.from, "me");
  assert.equal(byTitle["Weather"].type, "bot");
  assert.equal(r.chats[0].title, "Анна Петренко", "most recent first");

  const filtered = await tool("list_chats", { query: "synp" });
  assert.deepEqual(filtered.chats.map((c: any) => c.title), ["Synplice team"]);
  assert.equal((await tool("list_chats", { limit: 2 })).chats.length, 2);
});

test("read_messages finds a chat by title, oldest first, and pages back", async () => {
  const r = await tool("read_messages", { chat: "Анна Петренко", limit: 10 });
  assert.equal(r.chat.id, 100);
  assert.equal(r.messages.length, 10);
  const last = r.messages.at(-1);
  assert.equal(last.text, "Ты приедешь в субботу?");
  assert.equal(last.from, "Анна Петренко");
  assert.equal(last.reply_to, 1044);
  assert.equal(r.messages.at(-2).media, "photo");
  assert.ok(r.messages[0].id < last.id, "oldest first");
  assert.match(r.older, /before_id/);

  const older = await tool("read_messages", { chat: "100", limit: 5, before_id: r.messages[0].id });
  assert.equal(older.messages.length, 5);
  assert.equal(older.messages.at(-1).id, r.messages[0].id - 1);
  const own = older.messages.find((m: any) => m.out);
  assert.ok(own, "some messages are the owner's");
  assert.equal(own.from, "me");
});

test("chats resolve by id, @username and t.me link, and an unclear title asks for the id", async () => {
  assert.equal((await tool("read_messages", { chat: String(TEAM_ID), limit: 1 })).chat.title, "Synplice team");
  assert.equal((await tool("read_messages", { chat: "@synplice", limit: 1 })).chat.id, TEAM_ID);
  assert.equal((await tool("read_messages", { chat: "https://t.me/anna_p", limit: 1 })).chat.id, 100);
  assert.equal((await tool("read_messages", { chat: "семья", limit: 1 })).chat.id, -200);

  const ambiguous = await tool("read_messages", { chat: "Анна" });
  assert.match(ambiguous.error, /Several chats match/);
  assert.match(ambiguous.error, /id 100/);
  assert.match((await tool("read_messages", { chat: "Nobody here" })).error, /No chat called/);
  assert.match((await tool("read_messages", { chat: "@nobody_here_123" })).error, /No Telegram account or chat has this username/);
});

test("mark_as_read clears the unread count", async () => {
  const before = (await tool("list_chats")).chats.find((c: any) => c.id === 100);
  assert.ok(before.unread > 0);
  const r = await tool("read_messages", { chat: "@anna_p", limit: 3, mark_as_read: true });
  assert.equal(r.marked_as_read, true);
  const after = (await tool("list_chats", { unread_only: true })).chats.map((c: any) => c.id);
  assert.ok(!after.includes(100), JSON.stringify(after));
});

test("search_messages searches all chats or one chat", async () => {
  const all = await tool("search_messages", { query: "суббот" });
  assert.equal(all.scope, "all chats");
  const chats = all.messages.map((m: any) => m.chat.title).sort();
  assert.deepEqual(chats, ["Synplice team", "Анна Петренко"]);
  const one = await tool("search_messages", { query: "суббот", chat: "Synplice team" });
  assert.equal(one.messages.length, 1);
  assert.equal(one.messages[0].text, "Ок, суббота тоже подходит");
  assert.equal(one.messages[0].chat, undefined);
  assert.equal((await tool("search_messages", { query: "nothing like this" })).shown, 0);
});

test("send_message replies in a chat and the message shows up in it", async () => {
  const sent = await tool("send_message", { chat: "@anna_p", text: "Да, буду к обеду", reply_to: 1046 });
  assert.equal(sent.sent, true);
  assert.equal(sent.chat.id, 100);
  assert.ok(sent.message_id > 1046);
  assert.match(sent.date, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  const last = (await tool("read_messages", { chat: "100", limit: 1 })).messages[0];
  assert.deepEqual([last.id, last.text, last.out, last.from, last.reply_to], [sent.message_id, "Да, буду к обеду", true, "me", 1046]);

  const group = await tool("send_message", { chat: String(TEAM_ID), text: "Привет" });
  assert.equal(group.chat.title, "Synplice team");
  assert.ok(group.message_id);
});

test("send_message refuses empty and too long text", async () => {
  assert.match((await tool("send_message", { chat: "100", text: "x".repeat(4097) })).error, /4096/);
  assert.match((await tool("send_message", { chat: "100", text: "   " })).error, /Missing "text"/);
});

test("unlinking on the login page forgets the session", async () => {
  const cookie = await openLogin();
  const r = await loginStep(cookie, "unlink");
  assert.match(r.error, /no longer holds a Telegram session/);
  assert.equal(r.linked.linked, false);
  assert.match((await tool("status")).error, /isn't linked yet/);
});
