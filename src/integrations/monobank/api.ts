/** Thin client for monobank's personal API (read-only). Docs: https://api.monobank.ua/docs/ */

export interface MonoAccount {
  id: string;
  sendId?: string;
  balance: number; // minor units, includes credit limit
  creditLimit: number;
  type: string; // black, white, platinum, iron, fop, yellow, eAid, ...
  currencyCode: number;
  cashbackType?: string;
  maskedPan?: string[];
  iban?: string;
}

export interface MonoJar {
  id: string;
  sendId?: string;
  title: string;
  description?: string;
  currencyCode: number;
  balance: number;
  goal?: number;
}

export interface MonoClientInfo {
  clientId?: string;
  name?: string;
  webHookUrl?: string;
  permissions?: string;
  accounts: MonoAccount[];
  jars?: MonoJar[];
}

export interface MonoStatementItem {
  id: string;
  time: number;
  description?: string;
  mcc?: number;
  originalMcc?: number;
  hold?: boolean;
  amount: number;
  operationAmount?: number;
  currencyCode?: number;
  commissionRate?: number;
  cashbackAmount?: number;
  balance?: number;
  comment?: string;
  receiptId?: string;
  invoiceId?: string;
  counterEdrpou?: string;
  counterIban?: string;
  counterName?: string;
}

export interface MonoRate {
  currencyCodeA: number;
  currencyCodeB: number;
  date: number;
  rateSell?: number;
  rateBuy?: number;
  rateCross?: number;
}

/** monobank answered 429: wait a minute before the next personal call. */
export class MonoRateLimitedError extends Error {
  constructor() {
    super("monobank allows one request per minute for this data; try again in a minute.");
  }
}

export class MonoHttpError extends Error {
  constructor(readonly status: number, body: string) {
    super(`monobank answered ${status}: ${body.slice(0, 200)}`);
  }
}

/** The API returns at most this many items per statement call. */
export const STATEMENT_PAGE_LIMIT = 500;

export class MonoApi {
  constructor(private readonly token: string, private readonly base = "https://api.monobank.ua") {}

  private async request<T>(path: string, init: RequestInit = {}, withToken = true): Promise<T> {
    const headers = new Headers(init.headers);
    if (withToken) headers.set("X-Token", this.token);
    const res = await fetch(this.base + path, { ...init, headers });
    if (res.status === 429) throw new MonoRateLimitedError();
    const text = await res.text();
    if (!res.ok) throw new MonoHttpError(res.status, text);
    return (text ? JSON.parse(text) : null) as T;
  }

  clientInfo(): Promise<MonoClientInfo> {
    return this.request("/personal/client-info");
  }

  /** Items newest first, at most 500; the range may be up to 31 days + 1 hour. */
  statement(account: string, fromSec: number, toSec: number): Promise<MonoStatementItem[]> {
    return this.request(`/personal/statement/${encodeURIComponent(account)}/${fromSec}/${toSec}`);
  }

  async setWebhook(url: string): Promise<void> {
    await this.request("/personal/webhook", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ webHookUrl: url }),
    });
  }

  currencyRates(): Promise<MonoRate[]> {
    return this.request("/bank/currency", {}, false);
  }
}
