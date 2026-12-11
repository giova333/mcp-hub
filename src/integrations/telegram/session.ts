/**
 * One Durable Object holds the Telegram connection for the whole hub.
 *
 * - It runs every Telegram request in one place, one account, one connection, so the session is
 *   never used from two Cloudflare locations at once (Telegram can revoke a session for that).
 * - A Durable Object has a 30-second CPU budget per request, where a free-plan Worker has 10 ms;
 *   MTProto's encryption and parsing fit comfortably.
 * - It keeps the connection open between calls and closes it after IDLE_MS without use.
 * - Its SQLite storage keeps the access hashes Telegram needs to open a chat by id, and the
 *   session made on the login page (login.ts).
 */
import { DurableObject } from "cloudflare:workers";
import wasm from "@mtcute/wasm/mtcute.wasm";
import { BaseTelegramClient, WebCryptoProvider, WebPlatform, WebSocketTransport } from "@mtcute/web";
import { MemoryStorage } from "@mtcute/core";
import type { Env } from "../../types";
import type { tl } from "@mtcute/core";
import { LOGIN_PAGE, TelegramApi, explainError, type CallFn, type ChatKind, type PeerCache, type PeerRow } from "./api";
import { fakeCall, fakeLoginCall } from "./fake";
import { LoginFlow, type LinkedUser, type LoginBackend, type LoginView } from "./login";

const IDLE_MS = 2 * 60_000;
/** A tool call that hasn't got an answer by then fails instead of waiting on reconnects. */
const CALL_TIMEOUT_MS = 25_000;
/** A login page session (after the owner password) lasts this long without use. */
const LOGIN_TTL_MS = 15 * 60_000;

export const NOT_LINKED =
  `Telegram isn't linked yet. The owner of this hub opens ${LOGIN_PAGE} in a browser, enters the hub password ` +
  "and scans the QR code with the Telegram app (Settings → Devices → Link Desktop Device).";

/** The account linked on the login page, kept in Durable Object storage. */
interface Link {
  session: string;
  user: LinkedUser;
  linked_at: number;
}

/** Workers have no navigator.onLine, which mtcute would read as "offline". */
class WorkerPlatform extends WebPlatform {
  override getDeviceModel(): string {
    return "mcp-hub";
  }
  override isOnline(): boolean {
    return true;
  }
  override onNetworkChanged(): () => void {
    return () => {};
  }
}

class SqlPeerCache implements PeerCache {
  constructor(private readonly sql: SqlStorage) {
    sql.exec(`CREATE TABLE IF NOT EXISTS peers (
      id INTEGER PRIMARY KEY,
      kind TEXT NOT NULL,
      access_hash TEXT,
      title TEXT NOT NULL,
      username TEXT,
      in_dialogs INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    )`);
    sql.exec("CREATE INDEX IF NOT EXISTS peers_username ON peers (username COLLATE NOCASE)");
  }

  private static row(r: Record<string, SqlStorageValue>): PeerRow {
    return {
      id: Number(r.id),
      kind: r.kind as ChatKind,
      accessHash: (r.access_hash as string | null) ?? null,
      title: String(r.title),
      username: (r.username as string | null) ?? null,
    };
  }

  get(id: number): PeerRow | undefined {
    const r = this.sql.exec("SELECT * FROM peers WHERE id = ?", id).toArray()[0];
    return r ? SqlPeerCache.row(r) : undefined;
  }

  byUsername(username: string): PeerRow | undefined {
    const r = this.sql.exec("SELECT * FROM peers WHERE username = ? COLLATE NOCASE LIMIT 1", username).toArray()[0];
    return r ? SqlPeerCache.row(r) : undefined;
  }

  byTitle(query: string): PeerRow[] {
    const q = query.toLowerCase();
    // SQLite's lower() only folds ASCII, so match Cyrillic and other titles in JS.
    return this.sql
      .exec("SELECT * FROM peers WHERE in_dialogs = 1 ORDER BY updated_at DESC")
      .toArray()
      .map(SqlPeerCache.row)
      .filter((r) => r.title.toLowerCase().includes(q));
  }

  save(rows: PeerRow[], fromDialogs = false): void {
    const now = Date.now();
    for (const r of rows) {
      this.sql.exec(
        `INSERT INTO peers (id, kind, access_hash, title, username, in_dialogs, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           kind = excluded.kind,
           access_hash = COALESCE(excluded.access_hash, peers.access_hash),
           title = excluded.title,
           username = excluded.username,
           in_dialogs = MAX(peers.in_dialogs, excluded.in_dialogs),
           updated_at = excluded.updated_at`,
        r.id, r.kind, r.accessHash, r.title, r.username, fromDialogs ? 1 : 0, now,
      );
    }
  }
}

type Method = "status" | "listChats" | "readMessages" | "searchMessages" | "sendMessage";

interface LoginTicket {
  ticket: string;
  expires: number;
  flow: LoginFlow | undefined;
}

export interface LinkInfo {
  linked: boolean;
  via: "login page" | "TELEGRAM_SESSION secret" | null;
  account: string | null;
  linked_at: string | null;
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export class TelegramSession extends DurableObject<Env> {
  private client: BaseTelegramClient | undefined;
  private api: TelegramApi | undefined;
  private readonly cache: SqlPeerCache;
  private lastUsed = 0;
  private link: Link | null | undefined;
  private login: LoginTicket | undefined;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.cache = new SqlPeerCache(ctx.storage.sql);
  }

  private get fake(): boolean {
    return this.env.TELEGRAM_FAKE_API === "1";
  }

  private async savedLink(): Promise<Link | null> {
    if (this.link === undefined) this.link = (await this.ctx.storage.get<Link>("link")) ?? null;
    return this.link;
  }

  /** The session to use: the one linked on the login page, else the TELEGRAM_SESSION secret. */
  private async sessionString(): Promise<{ session: string; via: LinkInfo["via"] } | undefined> {
    const link = await this.savedLink();
    if (link) return { session: link.session, via: "login page" };
    const secret = this.env.TELEGRAM_SESSION?.trim();
    return secret ? { session: secret, via: "TELEGRAM_SESSION secret" } : undefined;
  }

  private newClient(forLogin: boolean): BaseTelegramClient {
    const env = this.env;
    return new BaseTelegramClient({
      apiId: Number(env.TELEGRAM_API_ID ?? 0),
      apiHash: env.TELEGRAM_API_HASH ?? "",
      storage: new MemoryStorage(),
      crypto: new WebCryptoProvider({ wasmInput: wasm }),
      transport: new WebSocketTransport(),
      platform: new WorkerPlatform(),
      initConnectionOptions: { appVersion: "1.0" },
      // Sign-in needs Telegram's updateLoginToken; tool calls need no updates at all.
      disableUpdates: !forLogin,
      updates: false,
      logLevel: 1,
    });
  }

  private async open(): Promise<TelegramApi> {
    if (this.api) return this.api;
    const env = this.env;
    if (!this.fake && !(env.TELEGRAM_API_ID && env.TELEGRAM_API_HASH)) {
      throw new Error("Telegram isn't set up: add the TELEGRAM_API_ID and TELEGRAM_API_HASH secrets and run the workflow.");
    }
    const found = await this.sessionString();
    if (!found) throw new Error(NOT_LINKED);
    const client = this.newClient(false);
    // Tests swap the network for a fake API but still load mtcute's crypto (its WebAssembly).
    const ready = this.fake ? client.prepare() : client.importSession(found.session, true);
    ready.catch(() => {
      // A bad session string: start over on the next call rather than keep the failed client.
      if (this.client === client) void this.close();
    });
    const call: CallFn = this.fake
      ? async (request) => (await ready, fakeCall(request))
      : async (request) => (await ready, client.call(request as never) as never);
    this.client = client;
    this.api = new TelegramApi(call, this.cache);
    return this.api;
  }

  private async close(): Promise<void> {
    const client = this.client;
    this.client = undefined;
    this.api = undefined;
    await client?.destroy().catch(() => {});
  }

  async alarm(): Promise<void> {
    if (this.login && Date.now() > this.login.expires) await this.endLogin();
    if (Date.now() - this.lastUsed >= IDLE_MS - 1000) await this.close();
    const next = Math.max(this.lastUsed + IDLE_MS, this.login?.expires ?? 0);
    if (next > Date.now()) await this.ctx.storage.setAlarm(next);
  }

  private async run(method: Method, args: Record<string, unknown>, timezone: string): Promise<unknown> {
    this.lastUsed = Date.now();
    await this.ctx.storage.setAlarm(this.lastUsed + IDLE_MS);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("TIMEOUT")), CALL_TIMEOUT_MS);
    });
    try {
      const api = await this.open();
      return await Promise.race([this.dispatch(api, method, args, timezone), timeout]);
    } catch (e) {
      if (e instanceof Error && e.message === "TIMEOUT") {
        await this.close();
        throw new Error(
          method === "sendMessage"
            ? `Telegram didn't confirm within ${CALL_TIMEOUT_MS / 1000} seconds, so the message may or may not have gone out. Read the chat before sending again.`
            : `Telegram didn't answer within ${CALL_TIMEOUT_MS / 1000} seconds. Try again in a minute.`,
        );
      }
      const message = explainError(e);
      if (message.startsWith("Telegram no longer accepts")) {
        await this.close();
        // A dead session from the login page is useless; forget it so the next call says to link again.
        if (this.link) await this.forgetLink();
      }
      throw new Error(message);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private async dispatch(api: TelegramApi, method: Method, args: Record<string, unknown>, timezone: string): Promise<unknown> {
    switch (method) {
      case "status": {
        const info = await this.linkInfo();
        return { ...(await api.status()), linked_via: info.via };
      }
      case "listChats":
        return api.listChats(args, timezone);
      case "readMessages":
        return api.readMessages(args, timezone);
      case "searchMessages":
        return api.searchMessages(args, timezone);
      case "sendMessage":
        return api.sendMessage(args, timezone);
    }
  }

  status(timezone: string) {
    return this.run("status", {}, timezone);
  }
  listChats(args: Record<string, unknown>, timezone: string) {
    return this.run("listChats", args, timezone);
  }
  readMessages(args: Record<string, unknown>, timezone: string) {
    return this.run("readMessages", args, timezone);
  }
  searchMessages(args: Record<string, unknown>, timezone: string) {
    return this.run("searchMessages", args, timezone);
  }
  sendMessage(args: Record<string, unknown>, timezone: string) {
    return this.run("sendMessage", args, timezone);
  }

  // ---------- login page ----------

  async linkInfo(): Promise<LinkInfo> {
    const link = await this.savedLink();
    if (link) {
      const u = link.user;
      return {
        linked: true,
        via: "login page",
        account: u.username ? `${u.name} (@${u.username})` : u.name,
        linked_at: new Date(link.linked_at).toISOString(),
      };
    }
    if (this.env.TELEGRAM_SESSION?.trim()) return { linked: true, via: "TELEGRAM_SESSION secret", account: null, linked_at: null };
    return { linked: false, via: null, account: null, linked_at: null };
  }

  /** Starts a login page session. The Worker calls this only after checking the owner password. */
  async loginBegin(): Promise<string> {
    await this.endLogin();
    const ticket = [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("");
    this.login = { ticket, expires: Date.now() + LOGIN_TTL_MS, flow: undefined };
    await this.ctx.storage.setAlarm(Math.max(this.lastUsed + IDLE_MS, this.login.expires));
    return ticket;
  }

  private checkTicket(ticket: string): LoginTicket {
    const login = this.login;
    if (!login || Date.now() > login.expires || !constantTimeEqual(ticket, login.ticket)) {
      throw new Error("LOGIN_EXPIRED");
    }
    login.expires = Date.now() + LOGIN_TTL_MS;
    return login;
  }

  private async endLogin(): Promise<void> {
    const flow = this.login?.flow;
    this.login = undefined;
    await flow?.destroy();
  }

  /** One step of the sign-in on the login page; see login.ts. */
  async loginStep(ticket: string, action: string, input: Record<string, unknown>): Promise<LoginView & { linked: LinkInfo }> {
    const login = this.checkTicket(ticket);
    if (action === "unlink") {
      const note = await this.unlink();
      return { stage: "start", error: note, linked: await this.linkInfo() };
    }
    if (!this.fake && !(this.env.TELEGRAM_API_ID && this.env.TELEGRAM_API_HASH)) {
      return { stage: "start", error: "Add the TELEGRAM_API_ID and TELEGRAM_API_HASH secrets and run the workflow first.", linked: await this.linkInfo() };
    }
    if (action === "restart" || (login.flow?.finished && action !== "view")) {
      await login.flow?.destroy();
      login.flow = undefined;
    }
    if (!login.flow) {
      if (action === "view") return { stage: "start", linked: await this.linkInfo() };
      login.flow = new LoginFlow(this.loginBackend(), (session, user) => this.saveLink(session, user));
    }
    const view = await login.flow.step(action === "restart" ? "view" : action, input);
    return { ...view, linked: await this.linkInfo() };
  }

  private loginBackend(): LoginBackend {
    const apiId = Number(this.env.TELEGRAM_API_ID ?? 0);
    const apiHash = this.env.TELEGRAM_API_HASH ?? "";
    if (this.fake) {
      let scanned = () => {};
      const call = fakeLoginCall(() => scanned());
      const client = this.newClient(true); // only for mtcute's SRP math; it never connects
      return {
        apiId, apiHash, call,
        changePrimaryDc: async () => {},
        computeSrp: async (pw, plain) => (await client.prepare(), client.computeSrpParams(pw, plain)),
        sessionFor: async (auth) => `fake-session:${(auth.user as tl.RawUser).id}:${Date.now()}`,
        onScanned: (fn) => {
          scanned = fn;
        },
        destroy: () => client.destroy(),
      };
    }
    const client = this.newClient(true);
    return {
      apiId, apiHash,
      call: (request) => client.call(request as never),
      changePrimaryDc: (dcId) => client.changePrimaryDc(dcId),
      computeSrp: (pw, plain) => client.computeSrpParams(pw, plain),
      sessionFor: async (auth) => {
        await client.notifyLoggedIn(auth);
        return client.exportSession();
      },
      onScanned: (fn) => {
        client.onServerUpdate.add((update) => {
          if (update._ === "updateShort" && update.update._ === "updateLoginToken") fn();
        });
      },
      destroy: () => client.destroy(),
    };
  }

  private async saveLink(session: string, user: LinkedUser): Promise<void> {
    const previous = await this.savedLink();
    const link: Link = { session, user, linked_at: Date.now() };
    await this.ctx.storage.put("link", link);
    this.link = link;
    // Access hashes belong to the account that fetched them.
    if (!previous || previous.user.id !== user.id) this.ctx.storage.sql.exec("DELETE FROM peers");
    await this.close();
  }

  private async forgetLink(): Promise<void> {
    await this.ctx.storage.delete("link");
    this.link = null;
    this.ctx.storage.sql.exec("DELETE FROM peers");
    await this.close();
  }

  /** Signs the login page's session out of Telegram and forgets it. */
  private async unlink(): Promise<string> {
    const link = await this.savedLink();
    if (!link) return "Nothing to unlink: no account was linked on this page.";
    let note = "The hub no longer holds a Telegram session.";
    if (!this.fake) {
      try {
        const client = this.newClient(false);
        await client.importSession(link.session, true);
        await client.call({ _: "auth.logOut" });
        await client.destroy();
      } catch (e) {
        note += ` Telegram didn't confirm the sign-out (${explainError(e)}); you can also end the "mcp-hub" session in Telegram → Settings → Devices.`;
      }
    }
    await this.forgetLink();
    return note;
  }
}
