/** Bindings and settings of the Worker. Secrets are set with `wrangler secret put`. */
export interface Env {
  OAUTH_KV: KVNamespace;
  DB: D1Database;

  /** Password asked on the sign-in page when Claude connects. Secret. */
  OWNER_PASSWORD: string;
  /** Random string that makes webhook URLs unguessable. Secret. */
  WEBHOOK_SECRET?: string;
  /** Public https origin of the Worker, e.g. https://mcp-hub.you.workers.dev. Learned from the first request when unset. */
  PUBLIC_URL?: string;
  /** IANA time zone used for dates in tool input and output. */
  TIMEZONE?: string;
  /** Comma-separated ids of integrations to turn on. Unset: every integration whose secrets are present. */
  ENABLED_INTEGRATIONS?: string;

  // monobank
  MONOBANK_TOKEN?: string;
  MONOBANK_HISTORY_DAYS?: string;
  /** Only for local testing against a mock. */
  MONOBANK_API_BASE?: string;

  // Telegram (your own account over MTProto)
  /** Durable Object that holds the Telegram connection. Bound in wrangler.jsonc. */
  TELEGRAM?: DurableObjectNamespace<import("./integrations/telegram/session").TelegramSession>;
  /** From my.telegram.org → API development tools. */
  TELEGRAM_API_ID?: string;
  /** From my.telegram.org. Secret. */
  TELEGRAM_API_HASH?: string;
  /** Session string printed by scripts/telegram-login.mjs. Full access to the account. Secret. */
  TELEGRAM_SESSION?: string;
  /** "1" swaps Telegram for an in-memory fake. Only for tests. */
  TELEGRAM_FAKE_API?: string;
}

export interface JsonSchemaObject {
  type: "object";
  properties: Record<string, Record<string, unknown>>;
  required?: string[];
  additionalProperties?: boolean;
}

/** Small key/value store in D1, namespaced per integration. */
export interface StateStore {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface IntegrationContext {
  env: Env;
  db: D1Database;
  state: StateStore;
  timezone: string;
  /** Public https origin of this Worker, if known. */
  publicOrigin: string | undefined;
  waitUntil(promise: Promise<unknown>): void;
}

export interface ToolDef {
  /** Name without the integration prefix; the server exposes `<integration>_<name>`. */
  name: string;
  title: string;
  description: string;
  inputSchema: JsonSchemaObject;
  /** True when the tool only reads. telegram_send_message is the one tool that writes. */
  readOnly: boolean;
  run(args: Record<string, unknown>, ctx: IntegrationContext): Promise<unknown>;
}

/**
 * One data source exposed through the hub. To add a new one, create a folder under
 * src/integrations/, export an Integration, and list it in src/integrations/registry.ts.
 */
export interface Integration {
  /** Lowercase id, used as tool prefix, state namespace and webhook path. */
  id: string;
  title: string;
  /** One or two sentences for the MCP server instructions. */
  summary: string;
  /** True when the secrets this integration needs are present. */
  isConfigured(env: Env): boolean;
  tools: ToolDef[];
  /** Handles /hooks/<id>/<WEBHOOK_SECRET>. */
  webhook?(request: Request, ctx: IntegrationContext): Promise<Response>;
  /** Runs on every cron tick (each minute). Keep it to one upstream call. */
  scheduled?(ctx: IntegrationContext): Promise<void>;
  /**
   * Serves browser pages at /integrations/<id>/<subpath>, for example linking an account with
   * the provider's OAuth. These pages are outside the hub's OAuth: check access yourself.
   * Return undefined for a 404.
   */
  routes?(request: Request, ctx: IntegrationContext, subpath: string): Promise<Response | undefined>;
}
