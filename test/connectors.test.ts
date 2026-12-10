/**
 * End-to-end test of the hub's core: every integration is its own MCP server and OAuth protected
 * resource at /mcp/<id>. Runs the real Worker locally (wrangler dev, local D1 and KV) with
 * monobank and WHOOP both configured, against a tiny mock of the monobank API, and checks that
 * each connector is discovered, signed in to and served on its own, and that a token issued for
 * one connector is refused by the other.
 *
 * Run: npm test   (needs `npm install` first; takes about 20 seconds)
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createHash, randomBytes } from "node:crypto";

const ROOT = resolve(import.meta.dirname, "..");
const HUB_PORT = 8798;
const HUB = `http://127.0.0.1:${HUB_PORT}`;
const PASSWORD = "test-owner-password";

let mockServer: Server;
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
  // monobank mock: only the public currency endpoint, which needs no token.
  mockServer = createServer((req, res) => {
    if (req.url === "/bank/currency") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify([{ currencyCodeA: 840, currencyCodeB: 980, date: Math.floor(Date.now() / 1000), rateBuy: 41.1, rateSell: 41.6 }]));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => mockServer.listen(0, "127.0.0.1", r));
  const mockPort = (mockServer.address() as { port: number }).port;

  workDir = mkdtempSync(join(tmpdir(), "mcp-hub-core-test-"));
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
    WEBHOOK_SECRET: "test-webhook-secret",
    MONOBANK_TOKEN: "fake-token",
    MONOBANK_API_BASE: `http://127.0.0.1:${mockPort}`,
    WHOOP_CLIENT_ID: "whoop-client-id",
    WHOOP_CLIENT_SECRET: "whoop-client-secret",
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

interface SignIn {
  access: string;
  refresh: string;
  clientId: string;
  consentHtml: string;
}

/** Runs Claude's flow for one connector: discovery, registration, consent, code, token. */
async function signIn(connector: string, password = PASSWORD): Promise<SignIn> {
  const resource = `${HUB}/mcp/${connector}`;
  const redirect = "http://127.0.0.1:9/callback";
  const reg = await fetch(`${HUB}/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: `test ${connector}`, redirect_uris: [redirect], token_endpoint_auth_method: "none" }),
  });
  assert.equal(reg.status, 201, await reg.clone().text());
  const { client_id } = (await reg.json()) as { client_id: string };
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const authUrl = new URL(`${HUB}/authorize`);
  for (const [k, v] of Object.entries({
    response_type: "code", client_id, redirect_uri: redirect, code_challenge: challenge,
    code_challenge_method: "S256", state: "abcdefgh", resource,
  })) authUrl.searchParams.set(k, v);
  const consent = await fetch(authUrl, { redirect: "manual" });
  const consentHtml = await consent.text();
  assert.equal(consent.status, 200, consentHtml.slice(0, 500));
  const handle = /name="handle" value="([^"]+)"/.exec(consentHtml)?.[1];
  assert.ok(handle, consentHtml.slice(0, 500));
  const cookies = consent.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  const approve = await fetch(authUrl, {
    method: "POST", redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: cookies },
    body: new URLSearchParams({ handle, password, decision: "approve" }).toString(),
  });
  if (password !== PASSWORD) {
    assert.equal(approve.status, 401);
    return { access: "", refresh: "", clientId: client_id, consentHtml };
  }
  assert.equal(approve.status, 302, await approve.clone().text());
  const code = new URL(approve.headers.get("location")!).searchParams.get("code")!;
  const tok = await fetch(`${HUB}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirect, client_id, code_verifier: verifier, resource }).toString(),
  });
  assert.equal(tok.status, 200, await tok.clone().text());
  const body = (await tok.json()) as { access_token: string; refresh_token: string };
  return { access: body.access_token, refresh: body.refresh_token, clientId: client_id, consentHtml };
}

let rpcId = 0;
async function rpc(connector: string, token: string, method: string, params: Record<string, unknown> = {}) {
  return fetch(`${HUB}/mcp/${connector}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
  });
}

async function toolNames(connector: string, token: string): Promise<string[]> {
  const res = await rpc(connector, token, "tools/list");
  assert.equal(res.status, 200);
  const body = (await res.json()) as { result: { tools: { name: string }[] } };
  return body.result.tools.map((t) => t.name).sort();
}

let monobank: SignIn;
let whoop: SignIn;

// ---------- tests ----------

test("each connector is its own protected resource", async () => {
  for (const id of ["monobank", "whoop"]) {
    const res = await fetch(`${HUB}/mcp/${id}`, { method: "POST", body: "{}" });
    assert.equal(res.status, 401);
    const challenge = res.headers.get("www-authenticate") ?? "";
    assert.match(challenge, new RegExp(`resource_metadata="${HUB}/\\.well-known/oauth-protected-resource/mcp/${id}"`));

    const prm = await fetch(`${HUB}/.well-known/oauth-protected-resource/mcp/${id}`);
    assert.equal(prm.status, 200);
    const meta = (await prm.json()) as { resource: string; authorization_servers: string[]; resource_name: string };
    assert.equal(meta.resource, `${HUB}/mcp/${id}`);
    assert.deepEqual(meta.authorization_servers, [HUB]);
  }
  const as = await fetch(`${HUB}/.well-known/oauth-authorization-server`);
  assert.equal(as.status, 200);
  const asMeta = (await as.json()) as { authorization_endpoint: string; token_endpoint: string; registration_endpoint: string };
  assert.equal(asMeta.authorization_endpoint, `${HUB}/authorize`);
  assert.equal(asMeta.token_endpoint, `${HUB}/token`);
  assert.equal(asMeta.registration_endpoint, `${HUB}/register`);
});

test("the old shared /mcp address and unknown connectors are gone", async () => {
  assert.equal((await fetch(`${HUB}/mcp`, { method: "POST", body: "{}" })).status, 404);
  assert.equal((await fetch(`${HUB}/mcp/unknown`, { method: "POST", body: "{}" })).status, 404);
  assert.equal((await fetch(`${HUB}/.well-known/oauth-protected-resource/mcp/unknown`)).status, 404);
});

test("a wrong owner password is refused", async () => {
  const r = await signIn("monobank", "wrong-password");
  assert.equal(r.access, "");
});

test("signing in names the connector and grants access to it", async () => {
  monobank = await signIn("monobank");
  assert.match(monobank.consentHtml, /access to your monobank data/);
  whoop = await signIn("whoop");
  assert.match(whoop.consentHtml, /access to your WHOOP data/);
});

test("each connector lists only its own tools and names itself", async () => {
  assert.deepEqual(await toolNames("monobank", monobank.access), [
    "monobank_accounts", "monobank_currency_rates", "monobank_spending_summary", "monobank_sync_status", "monobank_transactions",
  ]);
  const whoopTools = await toolNames("whoop", whoop.access);
  assert.ok(whoopTools.length > 0);
  assert.ok(whoopTools.every((n) => n.startsWith("whoop_")), whoopTools.join(","));

  const init = await rpc("monobank", monobank.access, "initialize", { protocolVersion: "2025-06-18" });
  const info = ((await init.json()) as { result: { serverInfo: { name: string }; instructions: string } }).result;
  assert.equal(info.serverInfo.name, "mcp-hub-monobank");
  assert.doesNotMatch(info.instructions, /WHOOP/);
});

test("a token for one connector is refused by the other", async () => {
  assert.equal((await rpc("whoop", monobank.access, "tools/list")).status, 401);
  assert.equal((await rpc("monobank", whoop.access, "tools/list")).status, 401);
  // A tool of the other connector isn't callable through this one either.
  const res = await rpc("monobank", monobank.access, "tools/call", { name: "whoop_status", arguments: {} });
  const body = (await res.json()) as { error?: { code: number } };
  assert.equal(body.error?.code, -32602);
});

test("tools run, and a refreshed token stays bound to its connector", async () => {
  const res = await rpc("monobank", monobank.access, "tools/call", { name: "monobank_currency_rates", arguments: {} });
  const text = ((await res.json()) as { result: { content: { text: string }[]; isError?: boolean } }).result.content[0]!.text;
  assert.match(text, /USD/);

  const tok = await fetch(`${HUB}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: monobank.refresh, client_id: monobank.clientId }).toString(),
  });
  assert.equal(tok.status, 200, await tok.clone().text());
  const fresh = ((await tok.json()) as { access_token: string }).access_token;
  assert.equal((await rpc("monobank", fresh, "tools/list")).status, 200);
  assert.equal((await rpc("whoop", fresh, "tools/list")).status, 401);
});

test("webhooks and integration pages still work without a token", async () => {
  assert.equal((await fetch(`${HUB}/hooks/monobank/test-webhook-secret`)).status, 200);
  assert.equal((await fetch(`${HUB}/hooks/monobank/wrong`)).status, 404);
  assert.equal((await fetch(`${HUB}/integrations/whoop/connect`)).status, 200);
});
