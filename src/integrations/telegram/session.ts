/**
 * One Durable Object holds the Telegram connection for the whole hub.
 *
 * - It runs every Telegram request in one place, one account, one connection, so the session is
 *   never used from two Cloudflare locations at once (Telegram can revoke a session for that).
 * - A Durable Object has a 30-second CPU budget per request, where a free-plan Worker has 10 ms;
 *   MTProto's encryption and parsing fit comfortably.
 * - It keeps the connection open between calls and closes it after IDLE_MS without use.
 * - Its SQLite storage keeps the access hashes Telegram needs to open a chat by id.
 */
import { DurableObject } from "cloudflare:workers";
import wasm from "@mtcute/wasm/mtcute.wasm";
import { BaseTelegramClient, WebCryptoProvider, WebPlatform, WebSocketTransport } from "@mtcute/web";
import { MemoryStorage } from "@mtcute/core";
import type { Env } from "../../types";
import { TelegramApi, explainError, type CallFn, type ChatKind, type PeerCache, type PeerRow } from "./api";
import { fakeCall } from "./fake";

const IDLE_MS = 2 * 60_000;
/** A tool call that hasn't got an answer by then fails instead of waiting on reconnects. */
const CALL_TIMEOUT_MS = 25_000;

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

export class TelegramSession extends DurableObject<Env> {
  private client: BaseTelegramClient | undefined;
  private api: TelegramApi | undefined;
  private readonly cache: SqlPeerCache;
  private lastUsed = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.cache = new SqlPeerCache(ctx.storage.sql);
  }

  private open(): TelegramApi {
    if (this.api) return this.api;
    const env = this.env;
    const fake = env.TELEGRAM_FAKE_API === "1";
    if (!fake && !(env.TELEGRAM_API_ID && env.TELEGRAM_API_HASH && env.TELEGRAM_SESSION)) {
      throw new Error("Telegram isn't set up: add TELEGRAM_API_ID, TELEGRAM_API_HASH and TELEGRAM_SESSION.");
    }
    const client = new BaseTelegramClient({
      apiId: Number(env.TELEGRAM_API_ID ?? 0),
      apiHash: env.TELEGRAM_API_HASH ?? "",
      storage: new MemoryStorage(),
      crypto: new WebCryptoProvider({ wasmInput: wasm }),
      transport: new WebSocketTransport(),
      platform: new WorkerPlatform(),
      initConnectionOptions: { appVersion: "1.0" },
      disableUpdates: true,
      updates: false,
      logLevel: 1,
    });
    // Tests swap the network for a fake API but still load mtcute's crypto (its WebAssembly).
    const ready = fake ? client.prepare() : client.importSession(env.TELEGRAM_SESSION!.trim(), true);
    ready.catch(() => {
      // A bad session string: start over on the next call rather than keep the failed client.
      if (this.client === client) void this.close();
    });
    const call: CallFn = fake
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
    if (Date.now() - this.lastUsed >= IDLE_MS - 1000) await this.close();
    else await this.ctx.storage.setAlarm(this.lastUsed + IDLE_MS);
  }

  private async run(method: Method, args: Record<string, unknown>, timezone: string): Promise<unknown> {
    this.lastUsed = Date.now();
    await this.ctx.storage.setAlarm(this.lastUsed + IDLE_MS);
    const api = this.open();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("TIMEOUT")), CALL_TIMEOUT_MS);
    });
    try {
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
      if (message.startsWith("Telegram no longer accepts")) await this.close();
      throw new Error(message);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private async dispatch(api: TelegramApi, method: Method, args: Record<string, unknown>, timezone: string): Promise<unknown> {
    switch (method) {
      case "status":
        return api.status();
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
}
