import { D1State } from "./state";
import type { Env, Integration, IntegrationContext } from "./types";

const CORE_NS = "core";
let cachedOrigin: string | undefined;

export function timezoneOf(env: Env): string {
  return env.TIMEZONE || "Europe/Kyiv";
}

/** Public origin: PUBLIC_URL if set, otherwise the origin remembered from an authenticated request. */
export async function publicOrigin(env: Env): Promise<string | undefined> {
  if (env.PUBLIC_URL) return new URL(env.PUBLIC_URL).origin;
  if (cachedOrigin) return cachedOrigin;
  const stored = await new D1State(env.DB, CORE_NS).get<string>("public_origin");
  if (stored) cachedOrigin = stored;
  return stored;
}

/** Remembers the https origin Claude reached us on, so cron jobs can build webhook URLs. */
export async function rememberOrigin(env: Env, origin: string): Promise<void> {
  if (env.PUBLIC_URL || !origin.startsWith("https://") || cachedOrigin === origin) return;
  const state = new D1State(env.DB, CORE_NS);
  if ((await state.get<string>("public_origin")) !== origin) await state.set("public_origin", origin);
  cachedOrigin = origin;
}

export async function makeContext(
  env: Env,
  integration: Integration,
  waitUntil: (p: Promise<unknown>) => void,
): Promise<IntegrationContext> {
  return {
    env,
    db: env.DB,
    state: new D1State(env.DB, integration.id),
    timezone: timezoneOf(env),
    publicOrigin: await publicOrigin(env),
    waitUntil,
  };
}
