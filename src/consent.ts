/**
 * The sign-in page Claude opens when you connect one of the hub's connectors. You type
 * OWNER_PASSWORD and press Allow; nobody without the password can connect, even if they know the
 * server's address. The page names the connector, and the token it grants works only there.
 */
import { AuthorizationError, CimdFetchError, type ConsentDescription, type OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { enabledIntegrations } from "./integrations/registry";
import type { Env } from "./types";
import { escapeHtml, safeEqual } from "./util";

const MAX_FAILURES_PER_HOUR = 10;
const OWNER_ID = "owner";

function securityHeaders(headers = new Headers()): Headers {
  headers.set("Content-Type", "text/html; charset=utf-8");
  headers.set("X-Frame-Options", "DENY");
  // form-action covers the redirect after a POST, so it must allow the client's redirect URI.
  headers.set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https: http://localhost:* http://127.0.0.1:*; frame-ancestors 'none'");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("Cache-Control", "no-store");
  return headers;
}

/** What the consent page shows: the library's description plus the connector being connected. */
interface ConsentView extends ConsentDescription {
  connector: string;
}

/** The integration a resource URL (https://host/mcp/<id>) points at, by its title. */
function connectorTitle(env: Env, resource: string | undefined): string {
  const id = resource ? /\/mcp\/([a-z0-9-]+)$/.exec(new URL(resource).pathname)?.[1] : undefined;
  return enabledIntegrations(env).find((i) => i.id === id)?.title ?? "an unknown connector";
}

function page(details: ConsentView, handle: string, error?: string): string {
  const name = escapeHtml(details.clientName);
  const origin = details.clientDomain
    ? `The app is published by the domain <strong>${escapeHtml(details.clientDomain)}</strong>.`
    : "The app registered itself; its name is not verified.";
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Connect ${escapeHtml(details.connector)}</title>
<style>
body{font:16px/1.5 system-ui,sans-serif;max-width:28rem;margin:3rem auto;padding:0 1rem;color:#222}
input[type=password]{width:100%;padding:.6rem;font-size:1rem;box-sizing:border-box;margin:.5rem 0 1rem}
button{padding:.6rem 1.2rem;font-size:1rem;margin-right:.5rem}
.err{color:#b00020}.warn{background:#fff3cd;padding:.6rem}
</style></head><body>
<h1>Give ${name} access to your ${escapeHtml(details.connector)} data?</h1>
<p>${origin} Access will be sent to <strong>${escapeHtml(details.redirectHost)}</strong>.</p>
${details.redirectIsLoopback ? '<p class="warn">Access will go to a program on this computer. Continue only if you just started connecting yourself.</p>' : ""}
${error ? `<p class="err">${escapeHtml(error)}</p>` : ""}
<form method="post">
<input type="hidden" name="handle" value="${escapeHtml(handle)}">
<label>Owner password<input type="password" name="password" autocomplete="current-password" autofocus></label>
<button name="decision" value="approve">Allow</button><button name="decision" value="deny">Deny</button>
</form></body></html>`;
}

function textError(message: string, status = 400): Response {
  return new Response(message, { status, headers: { "Content-Type": "text/plain; charset=utf-8" } });
}

async function failuresThisHour(env: Env): Promise<{ key: string; count: number }> {
  const key = `login_failures:${Math.floor(Date.now() / 3_600_000)}`;
  const count = Number((await env.OAUTH_KV.get(key)) ?? "0");
  return { key, count };
}

export async function handleAuthorize(request: Request, env: Env, oauth: OAuthHelpers): Promise<Response> {
  if (!env.OWNER_PASSWORD) return textError("OWNER_PASSWORD is not set on the server.", 500);
  try {
    if (request.method === "GET") {
      const authRequest = await oauth.parseAuthRequest(request);
      const details: ConsentView = {
        ...(await oauth.describeConsent(authRequest)),
        connector: connectorTitle(env, authRequest.resource),
      };
      const consent = await oauth.beginConsent(authRequest);
      const headers = securityHeaders(consent.headers);
      // Keep the description for re-rendering after a wrong password.
      await env.OAUTH_KV.put(`consent_view:${consent.handle}`, JSON.stringify(details), { expirationTtl: 900 });
      return new Response(page(details, consent.handle), { headers });
    }

    if (request.method === "POST") {
      const form = await request.formData();
      const handle = String(form.get("handle") ?? "");
      if (form.get("decision") !== "approve") {
        const denied = await oauth.denyConsent(request, handle);
        return new Response(null, { status: 302, headers: denied.headers });
      }

      const { key, count } = await failuresThisHour(env);
      if (count >= MAX_FAILURES_PER_HOUR) return textError("Too many wrong attempts. Try again in an hour.", 429);

      const password = String(form.get("password") ?? "");
      if (!(await safeEqual(password, env.OWNER_PASSWORD))) {
        await env.OAUTH_KV.put(key, String(count + 1), { expirationTtl: 3600 });
        const saved = await env.OAUTH_KV.get(`consent_view:${handle}`);
        if (!saved) return textError("This page has expired. Start connecting again.");
        return new Response(page(JSON.parse(saved) as ConsentView, handle, "Wrong password."), {
          status: 401,
          headers: securityHeaders(),
        });
      }

      const approved = await oauth.approveConsent(request, handle);
      await env.OAUTH_KV.delete(`consent_view:${handle}`);
      const { redirectTo } = await oauth.completeAuthorization({
        request: approved.request,
        userId: OWNER_ID,
        metadata: { approvedAt: new Date().toISOString() },
        scope: approved.request.scope,
        props: { userId: OWNER_ID },
      });
      approved.headers.set("Location", redirectTo);
      return new Response(null, { status: 302, headers: approved.headers });
    }

    return textError("Method Not Allowed", 405);
  } catch (error) {
    if (error instanceof AuthorizationError && error.redirectTo) return Response.redirect(error.redirectTo, 302);
    if (error instanceof AuthorizationError) return textError(error.description ?? "Authorization error");
    if (error instanceof CimdFetchError) return textError("Could not verify the app that is connecting.");
    throw error;
  }
}
