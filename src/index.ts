import { OAuthAuthorizationServer, OAuthResourceServer } from "@cloudflare/workers-oauth-provider";
import { handleAuthorize } from "./consent";
import { makeContext } from "./context";
import { enabledIntegrations } from "./integrations/registry";
import { handleMcp } from "./mcp";
import type { Env, Integration } from "./types";
import { errorMessage, safeEqual } from "./util";

// Durable Object classes must be exported from the main module.
export { TelegramSession } from "./integrations/telegram";

/**
 * One Worker, one sign-in, but every integration is its own MCP server and its own OAuth
 * protected resource at /mcp/<id>. Claude adds each URL as a separate custom connector, and a
 * token issued for one integration is not accepted by another.
 */
const MCP_PREFIX = "/mcp/";

function resourceUrl(origin: string, integrationId: string): string {
  return `${origin}${MCP_PREFIX}${integrationId}`;
}

interface Hub {
  authServer: OAuthAuthorizationServer<Env>;
  resources: Map<string, OAuthResourceServer<Env>>;
}

/**
 * The resource list is fixed when the authorization server is built, so build one per origin
 * and set of enabled integrations. Both only change with a deploy or a new address.
 */
const hubs = new Map<string, Hub>();

function hubFor(origin: string, integrations: Integration[]): Hub | undefined {
  if (!integrations.length) return undefined;
  const key = `${origin}|${integrations.map((i) => i.id).join(",")}`;
  let hub = hubs.get(key);
  if (hub) return hub;
  if (hubs.size >= 16) hubs.clear(); // a Worker only answers on a few addresses; stay bounded anyway

  const authServer = new OAuthAuthorizationServer<Env>({
    issuer: origin,
    resources: integrations.map((i) => resourceUrl(origin, i.id)),
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/token",
    clientRegistrationEndpoint: "/register",
    clientIdMetadataDocumentEnabled: true,
    accessTokenTTL: 3600,
    refreshTokenTTL: 90 * 24 * 3600,
  });

  const resources = new Map<string, OAuthResourceServer<Env>>();
  for (const integration of integrations) {
    resources.set(
      integration.id,
      new OAuthResourceServer<Env>({
        resourceMetadata: {
          resource: resourceUrl(origin, integration.id),
          authorization_servers: [origin],
          resource_name: `MCP Hub: ${integration.title}`,
          bearer_methods_supported: ["header"],
        },
        handler: { fetch: (req, env, ctx) => handleMcp(req, env as Env, ctx, integration) },
        validateToken: (env) => (resource, token) => authServer.validateToken(resource, token, env),
      }),
    );
  }

  hub = { authServer, resources };
  hubs.set(key, hub);
  return hub;
}

/** Paths the authorization server answers itself: discovery, token, registration. */
function isAuthServerPath(pathname: string): boolean {
  return (
    pathname === "/token" ||
    pathname === "/register" ||
    pathname.startsWith("/.well-known/oauth-authorization-server") ||
    pathname.startsWith("/.well-known/openid-configuration")
  );
}

const RESOURCE_PATH = /^\/mcp\/([a-z0-9-]+)(?:\/.*)?$/;
const RESOURCE_METADATA_PATH = /^\/\.well-known\/oauth-protected-resource\/mcp\/([a-z0-9-]+)$/;

function text(body: string, status = 200): Response {
  return new Response(body, { status, headers: { "Content-Type": "text/plain; charset=utf-8" } });
}

/** Pages and endpoints that need no access token: home, sign-in page, webhooks, integration pages. */
async function handleDefault(request: Request, env: Env, ctx: ExecutionContext, hub: Hub | undefined): Promise<Response> {
  const url = new URL(request.url);

  if (url.pathname === "/") {
    return text("MCP Hub is running. Each integration is its own connector at /mcp/<integration>, see the README.\n");
  }
  if (url.pathname === "/authorize") {
    if (!hub) return text("No integrations are configured on this server yet.", 404);
    return handleAuthorize(request, env, hub.authServer.getOAuthApi(env));
  }

  const hook = /^\/hooks\/([a-z0-9-]+)\/([^/]+)$/.exec(url.pathname);
  if (hook) {
    const [, id, secret] = hook;
    const integration = enabledIntegrations(env).find((i) => i.id === id);
    if (!integration?.webhook || !env.WEBHOOK_SECRET || !(await safeEqual(secret!, env.WEBHOOK_SECRET))) {
      return text("Not found", 404);
    }
    const context = await makeContext(env, integration, (p) => ctx.waitUntil(p));
    return integration.webhook(request, context);
  }

  const page = /^\/integrations\/([a-z0-9-]+)(\/.*)?$/.exec(url.pathname);
  if (page) {
    const [, id, subpath] = page;
    const integration = enabledIntegrations(env).find((i) => i.id === id);
    if (integration?.routes) {
      const context = await makeContext(env, integration, (p) => ctx.waitUntil(p));
      const response = await integration.routes(request, context, subpath ?? "/");
      if (response) return response;
    }
  }

  return text("Not found", 404);
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const hub = hubFor(url.origin, enabledIntegrations(env));

    const resourceMatch = RESOURCE_PATH.exec(url.pathname) ?? RESOURCE_METADATA_PATH.exec(url.pathname);
    if (resourceMatch) {
      const resource = hub?.resources.get(resourceMatch[1]!);
      return resource ? resource.fetch(request, env, ctx) : text("Not found", 404);
    }
    if (url.pathname === "/mcp") {
      return text("Each integration is its own connector now: use /mcp/<integration>, for example /mcp/monobank.", 404);
    }
    if (isAuthServerPath(url.pathname)) {
      return hub ? hub.authServer.fetch(request, env, ctx) : text("No integrations are configured on this server yet.", 404);
    }
    return handleDefault(request, env, ctx, hub);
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
