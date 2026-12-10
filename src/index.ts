import { OAuthProvider } from "@cloudflare/workers-oauth-provider";
import { handleAuthorize } from "./consent";
import { makeContext } from "./context";
import { enabledIntegrations } from "./integrations/registry";
import { handleMcp } from "./mcp";
import type { Env } from "./types";
import { errorMessage, safeEqual } from "./util";

/** Pages and endpoints that need no access token: home, sign-in page, webhooks. */
async function handleDefault(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);

  if (url.pathname === "/") {
    return new Response("MCP Hub is running. Connect Claude to /mcp.\n", { headers: { "Content-Type": "text/plain" } });
  }
  if (url.pathname === "/authorize") return handleAuthorize(request, env);

  const hook = /^\/hooks\/([a-z0-9-]+)\/([^/]+)$/.exec(url.pathname);
  if (hook) {
    const [, id, secret] = hook;
    const integration = enabledIntegrations(env).find((i) => i.id === id);
    if (!integration?.webhook || !env.WEBHOOK_SECRET || !(await safeEqual(secret!, env.WEBHOOK_SECRET))) {
      return new Response("Not found", { status: 404 });
    }
    const context = await makeContext(env, integration, (p) => ctx.waitUntil(p));
    return integration.webhook(request, context);
  }

  return new Response("Not found", { status: 404 });
}

const providers = new Map<string, OAuthProvider<Env>>();

/** The OAuth resource is the /mcp URL on the origin Claude connects to. */
function providerFor(origin: string): OAuthProvider<Env> {
  let provider = providers.get(origin);
  if (!provider) {
    provider = new OAuthProvider<Env>({
      apiRoute: "/mcp",
      apiHandler: { fetch: (req, env, ctx) => handleMcp(req, env as Env, ctx) },
      defaultHandler: { fetch: (req, env, ctx) => handleDefault(req as Request, env as Env, ctx) },
      authorizeEndpoint: "/authorize",
      tokenEndpoint: "/token",
      clientRegistrationEndpoint: "/register",
      clientIdMetadataDocumentEnabled: true,
      resourceMetadata: { resource: `${origin}/mcp`, resource_name: "Personal MCP Hub" },
      accessTokenTTL: 3600,
      refreshTokenTTL: 90 * 24 * 3600,
    });
    providers.set(origin, provider);
  }
  return provider;
}

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return providerFor(new URL(request.url).origin).fetch(request, env, ctx);
  },

  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    for (const integration of enabledIntegrations(env)) {
      if (!integration.scheduled) continue;
      const context = await makeContext(env, integration, (p) => ctx.waitUntil(p));
      try {
        await integration.scheduled(context);
      } catch (e) {
        console.error(`[${integration.id}] scheduled step failed: ${errorMessage(e)}`);
        await context.state.set("last_cron_error", { at: new Date().toISOString(), message: errorMessage(e) });
      }
    }
  },
} satisfies ExportedHandler<Env>;
