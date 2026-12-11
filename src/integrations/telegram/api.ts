/**
 * The Telegram tools, written against the raw Telegram API (TL methods), so the same code runs
 * with mtcute's client in production and with a fake `call` in tests. Chats are addressed by
 * their "marked" id (users: id, basic groups: -id, channels and supergroups: -100…id), by
 * @username, or by title. Access hashes for those ids are kept in a small peer cache.
 */
import { Long, type tl } from "@mtcute/core";
import { formatLocal, parseDateInput } from "../../util";

/** Makes one raw API call. */
export type CallFn = <T extends tl.RpcMethod>(request: T) => Promise<tl.RpcCallReturn[T["_"]]>;

export type ChatKind = "user" | "bot" | "group" | "supergroup" | "channel";

export interface PeerRow {
  /** Marked id. */
  id: number;
  kind: ChatKind;
  /** Null for "min" peers, whose access hash can't be used. */
  accessHash: string | null;
  title: string;
  username: string | null;
}

export interface PeerCache {
  get(id: number): PeerRow | undefined;
  byUsername(username: string): PeerRow | undefined;
  /** Chats from the chat list whose title contains `query`, case-insensitive. */
  byTitle(query: string): PeerRow[];
  /** Upserts rows; `fromDialogs` marks them as chats in the user's chat list. */
  save(rows: PeerRow[], fromDialogs?: boolean): void;
}

export const MAX_TEXT = 4096;
const CHANNEL_BASE = 1_000_000_000_000;
const PREVIEW_CHARS = 200;

// ---------- ids and peers ----------

export function markedId(peer: tl.TypePeer): number {
  switch (peer._) {
    case "peerUser":
      return peer.userId;
    case "peerChat":
      return -peer.chatId;
    case "peerChannel":
      return -(CHANNEL_BASE + peer.channelId);
  }
}

function rowsFrom(users: tl.TypeUser[] = [], chats: tl.TypeChat[] = []): PeerRow[] {
  const rows: PeerRow[] = [];
  for (const u of users) {
    if (u._ !== "user") continue;
    const name = [u.firstName, u.lastName].filter(Boolean).join(" ");
    const username = u.username ?? u.usernames?.find((x) => x.active)?.username ?? null;
    rows.push({
      id: u.id,
      kind: u.bot ? "bot" : "user",
      accessHash: u.min || !u.accessHash ? null : u.accessHash.toString(),
      title: u.self ? "Saved Messages" : u.deleted ? "Deleted account" : name || (username ? `@${username}` : `User ${u.id}`),
      username,
    });
  }
  for (const c of chats) {
    switch (c._) {
      case "chat":
      case "chatForbidden":
        rows.push({ id: -c.id, kind: "group", accessHash: "0", title: c.title, username: null });
        break;
      case "channel":
        rows.push({
          id: -(CHANNEL_BASE + c.id),
          kind: c.broadcast ? "channel" : "supergroup",
          accessHash: c.min || !c.accessHash ? null : c.accessHash.toString(),
          title: c.title,
          username: c.username ?? c.usernames?.find((x) => x.active)?.username ?? null,
        });
        break;
      case "channelForbidden":
        rows.push({
          id: -(CHANNEL_BASE + c.id),
          kind: c.broadcast ? "channel" : "supergroup",
          accessHash: c.accessHash.toString(),
          title: c.title,
          username: null,
        });
        break;
    }
  }
  return rows;
}

function inputPeer(row: PeerRow): tl.TypeInputPeer {
  if (row.kind === "group") return { _: "inputPeerChat", chatId: -row.id };
  if (row.accessHash === null) {
    throw new Error(`Telegram hasn't given full access details for "${row.title}" yet. Open the chat list (telegram_list_chats) and try again.`);
  }
  const accessHash = Long.fromString(row.accessHash);
  if (row.kind === "user" || row.kind === "bot") return { _: "inputPeerUser", userId: row.id, accessHash };
  return { _: "inputPeerChannel", channelId: -row.id - CHANNEL_BASE, accessHash };
}

function inputChannel(row: PeerRow): tl.TypeInputChannel {
  const peer = inputPeer(row);
  if (peer._ !== "inputPeerChannel") throw new Error("Not a channel");
  return { _: "inputChannel", channelId: peer.channelId, accessHash: peer.accessHash };
}

// ---------- messages ----------

function textOf(t: tl.TypeTextWithEntities | string | undefined): string {
  if (!t) return "";
  return typeof t === "string" ? t : t.text;
}

function mediaKind(media: tl.TypeMessageMedia | undefined): string | undefined {
  if (!media) return undefined;
  switch (media._) {
    case "messageMediaEmpty":
    case "messageMediaWebPage":
      return undefined;
    case "messageMediaPhoto":
      return "photo";
    case "messageMediaGeo":
    case "messageMediaGeoLive":
    case "messageMediaVenue":
      return "location";
    case "messageMediaContact":
      return `contact: ${[media.firstName, media.lastName].filter(Boolean).join(" ")}`;
    case "messageMediaPoll":
      return `poll: ${textOf(media.poll.question as tl.TypeTextWithEntities | string)}`;
    case "messageMediaDocument": {
      const doc = media.document;
      if (!doc || doc._ !== "document") return "file";
      let kind = "file";
      let name = "";
      for (const a of doc.attributes) {
        if (a._ === "documentAttributeAudio") kind = a.voice ? "voice message" : `audio${a.title ? `: ${a.title}` : ""}`;
        else if (a._ === "documentAttributeVideo") kind = a.roundMessage ? "video message" : kind === "GIF" ? kind : "video";
        else if (a._ === "documentAttributeSticker") kind = `sticker ${a.alt}`.trim();
        else if (a._ === "documentAttributeAnimated") kind = "GIF";
        else if (a._ === "documentAttributeFilename") name = a.fileName;
      }
      return kind === "file" && name ? `file: ${name}` : kind;
    }
    default:
      return media._.replace(/^messageMedia/, "").toLowerCase();
  }
}

export interface MessageView {
  id: number;
  date: string;
  chat?: { id: number; title: string };
  from?: string;
  from_id?: number;
  out?: true;
  text?: string;
  media?: string;
  reply_to?: number;
  forwarded_from?: string;
  edited?: true;
  service?: string;
}

class Names {
  private map = new Map<number, PeerRow>();
  constructor(private readonly cache: PeerCache, rows: PeerRow[]) {
    for (const r of rows) this.map.set(r.id, r);
  }
  get(id: number): PeerRow | undefined {
    return this.map.get(id) ?? this.cache.get(id);
  }
  title(id: number): string {
    return this.get(id)?.title ?? String(id);
  }
}

function messageView(m: tl.TypeMessage, names: Names, selfId: number, timezone: string, withChat: boolean): MessageView | null {
  if (m._ === "messageEmpty") return null;
  const chatId = markedId(m.peerId);
  let fromId: number;
  if (m.fromId) fromId = markedId(m.fromId);
  else if (m.out) fromId = selfId;
  else fromId = chatId; // private chats and channel posts
  const view: MessageView = {
    id: m.id,
    date: formatLocal(m.date, timezone),
    ...(withChat ? { chat: { id: chatId, title: names.title(chatId) } } : {}),
    from: m.out ? "me" : names.title(fromId),
    from_id: fromId,
  };
  if (m.out) view.out = true;
  if (m.replyTo?._ === "messageReplyHeader" && m.replyTo.replyToMsgId) view.reply_to = m.replyTo.replyToMsgId;
  if (m._ === "messageService") {
    view.service = m.action._.replace(/^messageAction/, "");
    return view;
  }
  if (m.message) view.text = m.message;
  const media = mediaKind(m.media);
  if (media) view.media = media;
  if (m.fwdFrom) {
    const f = m.fwdFrom;
    view.forwarded_from = f.fromName ?? (f.fromId ? names.title(markedId(f.fromId)) : "hidden user");
  }
  if (m.editDate && !m.editHide) view.edited = true;
  return view;
}

function preview(text: string | undefined): string | undefined {
  if (!text) return text;
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > PREVIEW_CHARS ? `${flat.slice(0, PREVIEW_CHARS)}…` : flat;
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = Number(value ?? fallback);
  return Math.min(Math.max(Number.isFinite(n) ? Math.floor(n) : fallback, min), max);
}

/** Pulls messages and peers out of any messages.Messages answer. */
function messagesOf(res: tl.messages.TypeMessages): { messages: tl.TypeMessage[]; users: tl.TypeUser[]; chats: tl.TypeChat[]; count?: number } {
  if (res._ === "messages.messagesNotModified") return { messages: [], users: [], chats: [], count: res.count };
  return {
    messages: res.messages,
    users: res.users,
    chats: res.chats,
    count: res._ === "messages.messages" ? res.messages.length : res.count,
  };
}

// ---------- the tools ----------

export class TelegramApi {
  private selfId: number | undefined;
  private selfName = "";

  constructor(private readonly call: CallFn, private readonly cache: PeerCache) {}

  private remember(users?: tl.TypeUser[], chats?: tl.TypeChat[], fromDialogs = false): PeerRow[] {
    const rows = rowsFrom(users, chats);
    if (rows.length) this.cache.save(rows, fromDialogs);
    return rows;
  }

  async me(): Promise<{ id: number; name: string; username: string | null }> {
    if (this.selfId === undefined) {
      const [user] = await this.call({ _: "users.getUsers", id: [{ _: "inputUserSelf" }] });
      if (!user || user._ !== "user") throw new Error("Telegram didn't return the signed-in account.");
      this.remember([user]);
      this.selfId = user.id;
      this.selfName = [user.firstName, user.lastName].filter(Boolean).join(" ");
    }
    const row = this.cache.get(this.selfId);
    return { id: this.selfId, name: this.selfName, username: row?.username ?? null };
  }

  private async dialogs(limit: number, archived: boolean) {
    const res = await this.call({
      _: "messages.getDialogs",
      offsetDate: 0,
      offsetId: 0,
      offsetPeer: { _: "inputPeerEmpty" },
      limit,
      hash: Long.ZERO,
      ...(archived ? { folderId: 1 } : {}),
    });
    if (res._ === "messages.dialogsNotModified") return { dialogs: [], messages: [], rows: [] as PeerRow[], total: res.count };
    const rows = this.remember(res.users, res.chats, true);
    return {
      dialogs: res.dialogs,
      messages: res.messages,
      rows,
      total: res._ === "messages.dialogsSlice" ? res.count : res.dialogs.length,
    };
  }

  /** Finds a chat by "me", @username, t.me link, marked id or title. */
  async resolveChat(input: string): Promise<PeerRow> {
    const s = input.trim();
    if (!s) throw new Error("Say which chat: its id, @username or title.");
    if (/^(me|self|saved|saved messages|избранное|збережене)$/i.test(s)) {
      const me = await this.me();
      return this.cache.get(me.id)!;
    }
    const username = /^(?:@|(?:https?:\/\/)?t\.me\/)([A-Za-z0-9_]{4,32})\/?$/i.exec(s)?.[1];
    if (username) {
      const cached = this.cache.byUsername(username);
      if (cached?.accessHash) return cached;
      const res = await this.call({ _: "contacts.resolveUsername", username });
      this.remember(res.users, res.chats);
      const row = this.cache.get(markedId(res.peer));
      if (!row) throw new Error(`Couldn't find @${username}.`);
      return row;
    }
    if (/^-?\d+$/.test(s)) {
      const id = Number(s);
      let row = this.cache.get(id);
      if (!row?.accessHash) {
        await this.dialogs(100, false);
        row = this.cache.get(id);
      }
      if (!row) throw new Error(`No chat with id ${s} among your chats. Use telegram_list_chats to find it.`);
      return row;
    }
    let matches = this.cache.byTitle(s);
    if (!matches.length) {
      await this.dialogs(100, false);
      matches = this.cache.byTitle(s);
    }
    const exact = matches.filter((r) => r.title.toLowerCase() === s.toLowerCase());
    if (exact.length === 1) return exact[0]!;
    if (matches.length === 1) return matches[0]!;
    if (!matches.length) throw new Error(`No chat called "${s}" among your recent chats. Use telegram_list_chats, or pass @username or the chat id.`);
    const list = (exact.length ? exact : matches).slice(0, 8).map((r) => `"${r.title}" (id ${r.id}, ${r.kind})`).join("; ");
    throw new Error(`Several chats match "${s}": ${list}. Pass the id instead.`);
  }

  async status() {
    const me = await this.me();
    return { connected: true, account: { name: me.name, username: me.username ? `@${me.username}` : null } };
  }

  async listChats(args: Record<string, unknown>, timezone: string) {
    const limit = clampInt(args.limit, 30, 1, 100);
    const unreadOnly = args.unread_only === true;
    const filter = typeof args.query === "string" ? args.query.trim().toLowerCase() : "";
    const selfId = (await this.me()).id;
    const res = await this.dialogs(unreadOnly || filter ? 100 : limit, args.archived === true);
    const names = new Names(this.cache, res.rows);
    const top = new Map<string, tl.TypeMessage>();
    for (const m of res.messages) if (m._ !== "messageEmpty") top.set(`${markedId(m.peerId)}:${m.id}`, m);

    const chats = [];
    for (const d of res.dialogs) {
      if (d._ !== "dialog") continue;
      const id = markedId(d.peer);
      const row = names.get(id);
      const unread = d.unreadCount + (d.unreadMark ? 1 : 0);
      if (unreadOnly && !unread) continue;
      if (filter && !(row?.title.toLowerCase().includes(filter) || row?.username?.toLowerCase().includes(filter))) continue;
      const last = top.get(`${id}:${d.topMessage}`);
      const lastView = last ? messageView(last, names, selfId, timezone, false) : null;
      chats.push({
        id,
        title: row?.title ?? String(id),
        type: row?.kind,
        ...(row?.username ? { username: `@${row.username}` } : {}),
        unread,
        ...(d.unreadMentionsCount ? { unread_mentions: d.unreadMentionsCount } : {}),
        ...(d.pinned ? { pinned: true } : {}),
        ...(lastView
          ? { last_message: { date: lastView.date, from: lastView.from, text: preview(lastView.text) ?? lastView.media ?? lastView.service } }
          : {}),
      });
      if (chats.length >= limit) break;
    }
    return { total_chats: res.total, shown: chats.length, chats };
  }

  async readMessages(args: Record<string, unknown>, timezone: string) {
    const chat = await this.resolveChat(String(args.chat ?? ""));
    const limit = clampInt(args.limit, 30, 1, 100);
    const selfId = (await this.me()).id;
    const res = messagesOf(
      await this.call({
        _: "messages.getHistory",
        peer: inputPeer(chat),
        offsetId: clampInt(args.before_id, 0, 0, Number.MAX_SAFE_INTEGER),
        offsetDate: 0,
        addOffset: 0,
        limit,
        maxId: 0,
        minId: 0,
        hash: Long.ZERO,
      }),
    );
    const names = new Names(this.cache, this.remember(res.users, res.chats));
    const messages = res.messages
      .map((m) => messageView(m, names, selfId, timezone, false))
      .filter((m): m is MessageView => m !== null)
      .reverse(); // oldest first, like a chat
    const newest = messages.at(-1)?.id;
    let markedRead = false;
    if (args.mark_as_read === true && newest && !args.before_id) {
      if (chat.kind === "channel" || chat.kind === "supergroup") {
        await this.call({ _: "channels.readHistory", channel: inputChannel(chat), maxId: newest });
      } else {
        await this.call({ _: "messages.readHistory", peer: inputPeer(chat), maxId: newest });
      }
      markedRead = true;
    }
    return {
      chat: { id: chat.id, title: chat.title, type: chat.kind, ...(chat.username ? { username: `@${chat.username}` } : {}) },
      ...(markedRead ? { marked_as_read: true } : {}),
      messages,
      ...(messages.length === limit ? { older: `pass before_id: ${messages[0]!.id} for older messages` } : {}),
    };
  }

  async searchMessages(args: Record<string, unknown>, timezone: string) {
    const q = String(args.query ?? "").trim();
    if (!q) throw new Error('Missing "query".');
    const limit = clampInt(args.limit, 20, 1, 100);
    const minDate = typeof args.from === "string" && args.from.trim() ? parseDateInput(args.from, timezone) : 0;
    const maxDate = typeof args.to === "string" && args.to.trim() ? parseDateInput(args.to, timezone, true) : 0;
    const selfId = (await this.me()).id;
    const chatArg = typeof args.chat === "string" ? args.chat.trim() : "";
    const chat = chatArg ? await this.resolveChat(chatArg) : undefined;
    const res = messagesOf(
      chat
        ? await this.call({
            _: "messages.search",
            peer: inputPeer(chat),
            q,
            filter: { _: "inputMessagesFilterEmpty" },
            minDate,
            maxDate,
            offsetId: 0,
            addOffset: 0,
            limit,
            maxId: 0,
            minId: 0,
            hash: Long.ZERO,
          })
        : await this.call({
            _: "messages.searchGlobal",
            q,
            filter: { _: "inputMessagesFilterEmpty" },
            minDate,
            maxDate,
            offsetRate: 0,
            offsetPeer: { _: "inputPeerEmpty" },
            offsetId: 0,
            limit,
          }),
    );
    const names = new Names(this.cache, this.remember(res.users, res.chats));
    const messages = res.messages
      .map((m) => messageView(m, names, selfId, timezone, !chat))
      .filter((m): m is MessageView => m !== null);
    return {
      query: q,
      ...(chat ? { chat: { id: chat.id, title: chat.title } } : { scope: "all chats" }),
      found: res.count ?? messages.length,
      shown: messages.length,
      messages,
    };
  }

  async sendMessage(args: Record<string, unknown>, timezone: string) {
    const text = String(args.text ?? "");
    if (!text.trim()) throw new Error('Missing "text".');
    if (text.length > MAX_TEXT) throw new Error(`The text is ${text.length} characters; Telegram allows ${MAX_TEXT}.`);
    const chat = await this.resolveChat(String(args.chat ?? ""));
    const replyTo = args.reply_to === undefined || args.reply_to === null ? 0 : clampInt(args.reply_to, 0, 0, Number.MAX_SAFE_INTEGER);
    const randomId = Long.fromBits((Math.random() * 2 ** 32) | 0, (Math.random() * 2 ** 31) | 0);
    const res = await this.call({
      _: "messages.sendMessage",
      peer: inputPeer(chat),
      message: text,
      randomId,
      ...(replyTo ? { replyTo: { _: "inputReplyToMessage", replyToMsgId: replyTo } } : {}),
    });

    let id: number | undefined;
    let date: number | undefined;
    if (res._ === "updateShortSentMessage") {
      id = res.id;
      date = res.date;
    } else if (res._ === "updates" || res._ === "updatesCombined") {
      this.remember(res.users, res.chats);
      for (const u of res.updates) {
        if (u._ === "updateMessageID" && u.randomId.eq(randomId)) id = u.id;
      }
      for (const u of res.updates) {
        if ((u._ === "updateNewMessage" || u._ === "updateNewChannelMessage") && u.message._ !== "messageEmpty") {
          if (id === undefined || u.message.id === id) {
            id = u.message.id;
            date = u.message.date;
          }
        }
      }
    }
    return {
      sent: true,
      chat: { id: chat.id, title: chat.title },
      ...(id !== undefined ? { message_id: id } : {}),
      ...(date !== undefined ? { date: formatLocal(date, timezone) } : {}),
      ...(replyTo ? { reply_to: replyTo } : {}),
    };
  }
}

/** Turns Telegram's error codes into a sentence the model can act on. */
/** Stands for the login page's address in error messages; the tool layer fills in the real one. */
export const LOGIN_PAGE = "<login page>";

export function explainError(e: unknown): string {
  const text = typeof e === "object" && e && "text" in e ? String((e as { text: unknown }).text) : "";
  const message = e instanceof Error ? e.message : String(e);
  const code = text || message;
  if (/AUTH_KEY_UNREGISTERED|SESSION_REVOKED|SESSION_EXPIRED|USER_DEACTIVATED|AUTH_KEY_DUPLICATED|AUTH_KEY_INVALID/.test(code)) {
    return `Telegram no longer accepts the saved session (${code}). Link the account again: the owner of this hub opens ${LOGIN_PAGE} in a browser.`;
  }
  const flood = /FLOOD_WAIT_?(\d+)?/.exec(code);
  if (flood) return `Telegram asks to wait${flood[1] ? ` ${flood[1]} seconds` : ""} before the next request (${code}).`;
  if (/CHAT_WRITE_FORBIDDEN|USER_IS_BLOCKED|YOU_BLOCKED_USER|CHAT_ADMIN_REQUIRED|USER_BANNED_IN_CHANNEL/.test(code)) {
    return `You can't send messages to this chat (${code}).`;
  }
  if (/PEER_ID_INVALID|CHANNEL_PRIVATE|CHANNEL_INVALID/.test(code)) {
    return `Telegram can't open this chat (${code}). Use telegram_list_chats and pass the chat id from there.`;
  }
  if (/USERNAME_NOT_OCCUPIED|USERNAME_INVALID/.test(code)) return `No Telegram account or chat has this username (${code}).`;
  return message;
}
