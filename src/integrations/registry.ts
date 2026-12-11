import type { Env, Integration } from "../types";
import { monobank } from "./monobank";
import { telegram } from "./telegram";
import { whoop } from "./whoop";

/**
 * Every integration the hub knows. Add new ones here (for example a grocery store or a
 * fitness band): each brings its own tools, tables (migrations/NNNN_<id>.sql), secrets,
 * and optionally a webhook and a cron step.
 */
export const ALL_INTEGRATIONS: Integration[] = [monobank, whoop, telegram];

export function enabledIntegrations(env: Env): Integration[] {
  const allow = env.ENABLED_INTEGRATIONS
    ? new Set(env.ENABLED_INTEGRATIONS.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean))
    : undefined;
  return ALL_INTEGRATIONS.filter((i) => (!allow || allow.has(i.id)) && i.isConfigured(env));
}
