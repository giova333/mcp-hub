/**
 * The login page at /integrations/telegram/login.
 *
 * GET shows the hub password form. POST checks OWNER_PASSWORD (sharing the hub's budget of wrong
 * guesses), starts a login session in the Durable Object and sets its ticket as an HttpOnly cookie.
 * The page's script then drives the steps through POST /integrations/telegram/login/step.
 * Nothing here is cached, framed or sent anywhere but your Worker.
 */
import type { IntegrationContext } from "../../types";
import { escapeHtml, jsonResponse, safeEqual } from "../../util";

export const LOGIN_PATH = "/integrations/telegram/login";
const COOKIE = "tg_login";
const MAX_FAILURES_PER_HOUR = 10;

export function loginPageUrl(ctx: IntegrationContext): string {
  return ctx.publicOrigin ? `${ctx.publicOrigin}${LOGIN_PATH}` : `<your hub address>${LOGIN_PATH}`;
}

function stub(ctx: IntegrationContext) {
  const ns = ctx.env.TELEGRAM;
  if (!ns) throw new Error("The TELEGRAM Durable Object binding is missing from wrangler.jsonc.");
  return ns.get(ns.idFromName("account"));
}

function headers(nonce?: string): Headers {
  const h = new Headers();
  h.set("Content-Type", "text/html; charset=utf-8");
  h.set("X-Frame-Options", "DENY");
  h.set(
    "Content-Security-Policy",
    `default-src 'none'; style-src 'unsafe-inline'; img-src data:; connect-src 'self'; form-action 'self'; frame-ancestors 'none'${nonce ? `; script-src 'nonce-${nonce}'` : ""}`,
  );
  h.set("Referrer-Policy", "no-referrer");
  h.set("Cache-Control", "no-store");
  return h;
}

const STYLE = `body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem;color:#222}
input{width:100%;padding:.6rem;font-size:1rem;box-sizing:border-box;margin:.4rem 0 1rem}
button{padding:.6rem 1.2rem;font-size:1rem;margin:0 .5rem .5rem 0;cursor:pointer}
.link{background:none;border:none;color:#0b57d0;padding:0;text-decoration:underline}
.err{color:#b00020}.ok{color:#1b5e20}.muted{color:#666;font-size:.9rem}
#qr svg{display:block;margin:1rem 0;max-width:100%;height:auto}
[hidden]{display:none!important}`;

function page(title: string, body: string, status = 200, h = headers(), script = ""): Response {
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title><style>${STYLE}</style></head>
<body><h1>${escapeHtml(title)}</h1>${body}${script}</body></html>`;
  return new Response(html, { status, headers: h });
}

async function passwordPage(ctx: IntegrationContext, error?: string, status = 200): Promise<Response> {
  const info = await stub(ctx).linkInfo();
  const state = info.linked
    ? `<p class="ok">Linked${info.account ? ` to ${escapeHtml(info.account)}` : ""} (via ${escapeHtml(info.via ?? "")}).</p>`
    : "<p>No Telegram account is linked yet.</p>";
  return page(
    "Telegram for your MCP Hub",
    `${state}
<p>Enter the hub password to link your Telegram account by QR code or phone number.</p>
${error ? `<p class="err">${escapeHtml(error)}</p>` : ""}
<form method="post">
<label>Hub owner password<input type="password" name="password" autocomplete="current-password" autofocus required></label>
<button>Continue</button>
</form>`,
    status,
  );
}

function readCookie(request: Request, name: string): string {
  for (const part of (request.headers.get("Cookie") ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return "";
}

async function handlePassword(request: Request, ctx: IntegrationContext): Promise<Response> {
  if (!ctx.env.OWNER_PASSWORD) return page("Not set up", "<p>OWNER_PASSWORD is not set on the server.</p>", 500);
  // Same counter as the hub's sign-in page, so all password forms share one budget of wrong guesses.
  const key = `login_failures:${Math.floor(Date.now() / 3_600_000)}`;
  const count = Number((await ctx.env.OAUTH_KV.get(key)) ?? "0");
  if (count >= MAX_FAILURES_PER_HOUR) return page("Too many attempts", "<p>Too many wrong passwords. Try again in an hour.</p>", 429);
  const form = await request.formData();
  if (!(await safeEqual(String(form.get("password") ?? ""), ctx.env.OWNER_PASSWORD))) {
    await ctx.env.OAUTH_KV.put(key, String(count + 1), { expirationTtl: 3600 });
    return passwordPage(ctx, "Wrong password.", 401);
  }

  const ticket = await stub(ctx).loginBegin();
  const nonce = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
  const h = headers(nonce);
  h.append("Set-Cookie", `${COOKIE}=${ticket}; Max-Age=900; Path=${LOGIN_PATH}; HttpOnly; Secure; SameSite=Strict`);
  return page("Link Telegram", LOGIN_BODY, 200, h, `<script nonce="${nonce}">${LOGIN_SCRIPT}</script>`);
}

async function handleStep(request: Request, ctx: IntegrationContext): Promise<Response> {
  // The cookie is SameSite=Strict; checking Origin as well keeps other sites from driving the steps.
  const origin = request.headers.get("Origin");
  if (origin && origin !== new URL(request.url).origin) return jsonResponse({ error: "Wrong origin." }, { status: 403 });
  const ticket = readCookie(request, COOKIE);
  if (!/^[0-9a-f]{64}$/.test(ticket)) return jsonResponse({ expired: true }, { status: 401 });
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return jsonResponse({ error: "Send JSON." }, { status: 400 });
  }
  const action = String(body.action ?? "view");
  const input: Record<string, unknown> = {};
  for (const k of ["phone", "code", "password"]) if (typeof body[k] === "string") input[k] = (body[k] as string).slice(0, 256);
  try {
    const view = await stub(ctx).loginStep(ticket, action, input);
    return jsonResponse(view, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    if (e instanceof Error && e.message.includes("LOGIN_EXPIRED")) return jsonResponse({ expired: true }, { status: 401 });
    return jsonResponse({ error: e instanceof Error ? e.message : String(e) }, { status: 500 });
  }
}

export async function loginRoutes(request: Request, ctx: IntegrationContext, subpath: string): Promise<Response | undefined> {
  if (subpath === "/login") {
    if (request.method === "GET") return passwordPage(ctx);
    if (request.method === "POST") return handlePassword(request, ctx);
    return new Response("Method not allowed", { status: 405 });
  }
  if (subpath === "/login/step" && request.method === "POST") return handleStep(request, ctx);
  return undefined;
}

const LOGIN_BODY = `
<p id="linked" class="ok" hidden></p>
<p id="error" class="err" role="alert" hidden></p>

<section id="start" hidden>
<p>Link your Telegram account by scanning a QR code with the Telegram app on your phone.</p>
<button data-go="qr">Show QR code</button>
<button class="link" data-show="phone">Use my phone number instead</button>
<button class="link" id="unlink" hidden>Unlink the account</button>
</section>

<section id="qr-step" hidden>
<p>In the Telegram app on your phone: <strong>Settings → Devices → Link Desktop Device</strong>, then scan this code.</p>
<div id="qr"></div>
<p class="muted">The code renews itself every 30 seconds. Keep this page open until it says linked.</p>
<button class="link" data-show="phone">Use my phone number instead</button>
</section>

<form id="phone" hidden>
<label>Phone number, international format<input name="phone" type="tel" autocomplete="tel" placeholder="+380…" required></label>
<button>Send me a code</button>
<button type="button" class="link" data-go="restart">Back</button>
</form>

<form id="code" hidden>
<p>Telegram sent a code to <strong id="sent-to"></strong>.</p>
<label>Code<input name="code" inputmode="numeric" autocomplete="one-time-code" required></label>
<button>Sign in</button>
<button type="button" class="link" data-go="restart">Start again</button>
</form>

<form id="password" hidden>
<p>Your account has two-step verification. Enter its password.</p>
<p class="muted" id="hint" hidden></p>
<label>Two-step verification password<input name="password" type="password" autocomplete="current-password" required></label>
<button>Finish</button>
<button type="button" class="link" data-go="restart">Start again</button>
</form>

<section id="done" hidden>
<p class="ok">Linked to <strong id="account"></strong>.</p>
<p>You can close this page. In Claude, the Telegram connector works now.</p>
</section>

<section id="expired" hidden>
<p>This page expired. <a href="${LOGIN_PATH}">Enter the hub password again</a>.</p>
</section>`;

const LOGIN_SCRIPT = `
(() => {
  const $ = (id) => document.getElementById(id);
  const input = (form) => $(form).querySelector("input");
  const sections = ["start", "qr-step", "phone", "code", "password", "done", "expired"];
  let timer = 0, busy = false;
  function show(id) { for (const s of sections) $(s).hidden = s !== id; }
  function render(v) {
    clearTimeout(timer);
    if (v.expired) { show("expired"); return; }
    $("error").hidden = !v.error; $("error").textContent = v.error || "";
    const l = v.linked || {};
    $("linked").hidden = !l.linked || v.stage === "done";
    $("linked").textContent = l.linked ? "Currently linked" + (l.account ? " to " + l.account : "") + " (via " + l.via + "). Linking again replaces it." : "";
    $("unlink").hidden = l.via !== "login page";
    if (v.stage === "qr") {
      show("qr-step");
      $("qr").innerHTML = v.qr_svg;
      timer = setTimeout(() => step("poll"), 2000);
    } else if (v.stage === "code") { show("code"); $("sent-to").textContent = v.code_sent_to; input("code").focus(); }
    else if (v.stage === "password") {
      show("password"); $("hint").hidden = !v.hint; $("hint").textContent = v.hint ? "Hint: " + v.hint : "";
      input("password").value = ""; input("password").focus();
    }
    else if (v.stage === "done") { show("done"); $("account").textContent = v.account; }
    else if (!$("phone").hidden && v.error) { /* stay on the phone form to show the error */ }
    else show("start");
  }
  async function step(action, data) {
    if (busy && action === "poll") { timer = setTimeout(() => step("poll"), 2000); return; }
    busy = true;
    try {
      const r = await fetch(location.pathname.replace(/\\/$/, "") + "/step", {
        method: "POST", headers: { "Content-Type": "application/json" }, credentials: "same-origin",
        body: JSON.stringify(Object.assign({ action }, data || {})),
      });
      render(await r.json());
    } catch (e) {
      render({ stage: "start", error: "The hub didn't answer: " + e.message });
    } finally { busy = false; }
  }
  document.addEventListener("click", (e) => {
    const t = e.target.closest("[data-go],[data-show]");
    if (!t) return;
    e.preventDefault();
    if (t.dataset.show) { clearTimeout(timer); $("error").hidden = true; show(t.dataset.show); input(t.dataset.show).focus(); }
    else step(t.dataset.go);
  });
  $("unlink").addEventListener("click", () => {
    if (confirm("Sign the hub out of your Telegram account?")) step("unlink");
  });
  for (const id of ["phone", "code", "password"]) {
    $(id).addEventListener("submit", (e) => {
      e.preventDefault();
      step(id, { [id]: input(id).value });
    });
  }
  step("view");
})();`;
