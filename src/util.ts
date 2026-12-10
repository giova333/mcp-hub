export function jsonResponse(data: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  headers.set("Content-Type", "application/json; charset=utf-8");
  return new Response(JSON.stringify(data), { ...init, headers });
}

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

export function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

/** Constant-time comparison of two strings (compares their SHA-256 digests). */
export async function safeEqual(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [da, db] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  const x = new Uint8Array(da);
  const y = new Uint8Array(db);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i]! ^ y[i]!;
  return diff === 0;
}

/** Offset of `timeZone` from UTC at the given instant, in milliseconds. */
function tzOffsetMs(utcMs: number, timeZone: string): number {
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const parts: Record<string, string> = {};
  for (const p of dtf.formatToParts(new Date(utcMs))) parts[p.type] = p.value;
  const asUtc = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour),
    Number(parts.minute),
    Number(parts.second),
  );
  return asUtc - Math.floor(utcMs / 1000) * 1000;
}

function localToEpochSec(
  y: number, mo: number, d: number, h: number, mi: number, s: number, timeZone: string,
): number {
  const guess = Date.UTC(y, mo - 1, d, h, mi, s);
  const off1 = tzOffsetMs(guess, timeZone);
  let t = guess - off1;
  const off2 = tzOffsetMs(t, timeZone);
  if (off2 !== off1) t = guess - off2;
  return Math.floor(t / 1000);
}

/**
 * Parses a date given to a tool. Accepts `YYYY-MM-DD` (local day in `timeZone`; start of day,
 * or end of day when `endOfDay`), `YYYY-MM-DDTHH:mm[:ss]` (local) or an ISO string with offset.
 */
export function parseDateInput(value: string, timeZone: string, endOfDay = false): number {
  const v = value.trim();
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (dateOnly) {
    const [y, mo, d] = [Number(dateOnly[1]), Number(dateOnly[2]), Number(dateOnly[3])];
    return endOfDay
      ? localToEpochSec(y, mo, d, 23, 59, 59, timeZone)
      : localToEpochSec(y, mo, d, 0, 0, 0, timeZone);
  }
  const local = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(v);
  if (local) {
    return localToEpochSec(
      Number(local[1]), Number(local[2]), Number(local[3]),
      Number(local[4]), Number(local[5]), Number(local[6] ?? 0), timeZone,
    );
  }
  const ms = Date.parse(v);
  if (Number.isNaN(ms)) throw new Error(`Cannot read date "${value}". Use YYYY-MM-DD.`);
  return Math.floor(ms / 1000);
}

/** "YYYY-MM-DD HH:mm" in the given zone. */
export function formatLocal(sec: number, timeZone: string): string {
  return new Date(sec * 1000)
    .toLocaleString("sv-SE", { timeZone, hour12: false })
    .slice(0, 16);
}

/** "YYYY-MM-DD" in the given zone. */
export function formatLocalDate(sec: number, timeZone: string): string {
  return formatLocal(sec, timeZone).slice(0, 10);
}

export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
