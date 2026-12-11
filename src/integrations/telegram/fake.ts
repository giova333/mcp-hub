/**
 * A tiny in-memory stand-in for the Telegram API, used only by the tests (TELEGRAM_FAKE_API=1).
 * It answers the few raw methods the tools use, in Telegram's own shapes, and refuses peers
 * that come with a wrong access hash, so the tests catch a broken peer cache.
 */
import { Long, type tl } from "@mtcute/core";

const SELF = 1;
const users: tl.RawUser[] = [
  { _: "user", id: SELF, self: true, accessHash: Long.fromInt(11), firstName: "Test", lastName: "Owner", username: "owner" },
  { _: "user", id: 100, accessHash: Long.fromInt(111), firstName: "Анна", lastName: "Петренко", username: "anna_p", contact: true },
  { _: "user", id: 101, accessHash: Long.fromInt(222), firstName: "Weather", bot: true, username: "weather_bot" },
];
const chats: tl.TypeChat[] = [
  { _: "chat", id: 200, title: "Семья", photo: { _: "chatPhotoEmpty" }, participantsCount: 4, date: 1, version: 1 },
  { _: "channel", id: 300, accessHash: Long.fromInt(333), title: "Synplice team", megagroup: true, username: "synplice", photo: { _: "chatPhotoEmpty" }, date: 1 },
  { _: "channel", id: 301, accessHash: Long.fromInt(444), title: "Анна: заметки", broadcast: true, photo: { _: "chatPhotoEmpty" }, date: 1 },
];

const CHANNEL_BASE = 1_000_000_000_000;
const now = Math.floor(Date.now() / 1000);
type Msg = tl.RawMessage | tl.RawMessageService;
const history = new Map<number, Msg[]>();
const read = new Map<number, number>();
let nextId = 1000;

function add(chat: number, peerId: tl.TypePeer, m: Partial<tl.RawMessage> & { message: string }, at: number): void {
  const list = history.get(chat) ?? [];
  list.push({ _: "message", id: nextId++, peerId, date: at, ...m } as tl.RawMessage);
  history.set(chat, list);
}

const anna: tl.TypePeer = { _: "peerUser", userId: 100 };
const family: tl.TypePeer = { _: "peerChat", chatId: 200 };
const team: tl.TypePeer = { _: "peerChannel", channelId: 300 };
for (let i = 0; i < 45; i++) {
  add(100, anna, { message: `Сообщение ${i + 1} от Анны`, out: i % 3 === 0 }, now - 3600 * (45 - i));
}
add(100, anna, { message: "", media: { _: "messageMediaPhoto", photo: { _: "photoEmpty", id: Long.ZERO } } }, now - 120);
add(100, anna, { message: "Ты приедешь в субботу?", replyTo: { _: "messageReplyHeader", replyToMsgId: 1044 } }, now - 60);
add(-200, family, { message: "Кто купит хлеб?", fromId: { _: "peerUser", userId: 100 } }, now - 500);
add(-(CHANNEL_BASE + 300), team, { message: "Деплой в пятницу", fromId: { _: "peerUser", userId: 100 } }, now - 900);
add(-(CHANNEL_BASE + 300), team, { message: "Ок, суббота тоже подходит", fromId: { _: "peerUser", userId: SELF }, out: true }, now - 800);
add(-(CHANNEL_BASE + 301), { _: "peerChannel", channelId: 301 }, { message: "Список покупок", post: true }, now - 86400);
add(101, { _: "peerUser", userId: 101 }, { message: "Сегодня +3, облачно" }, now - 7200);

function rpcError(code: number, text: string): Error {
  return Object.assign(new Error(`${code}: ${text}`), { code, text });
}

function chatOf(peer: tl.TypeInputPeer): number {
  switch (peer._) {
    case "inputPeerSelf":
      return SELF;
    case "inputPeerUser": {
      const u = users.find((x) => x.id === peer.userId);
      if (!u || !u.accessHash!.eq(peer.accessHash)) throw rpcError(400, "PEER_ID_INVALID");
      return u.id;
    }
    case "inputPeerChat":
      if (!chats.some((c) => c._ === "chat" && c.id === peer.chatId)) throw rpcError(400, "PEER_ID_INVALID");
      return -peer.chatId;
    case "inputPeerChannel": {
      const c = chats.find((x) => x._ === "channel" && x.id === peer.channelId) as tl.RawChannel | undefined;
      if (!c || !c.accessHash!.eq(peer.accessHash)) throw rpcError(400, "CHANNEL_INVALID");
      return -(CHANNEL_BASE + c.id);
    }
    default:
      throw rpcError(400, "PEER_ID_INVALID");
  }
}

function peerOf(chat: number): tl.TypePeer {
  if (chat > 0) return { _: "peerUser", userId: chat };
  if (chat > -CHANNEL_BASE) return { _: "peerChat", chatId: -chat };
  return { _: "peerChannel", channelId: -chat - CHANNEL_BASE };
}

function slice(messages: Msg[], count = messages.length): tl.messages.TypeMessages {
  return { _: "messages.messagesSlice", count, messages, users, chats, inexact: false } as tl.messages.TypeMessages;
}

export async function fakeCall(request: tl.RpcMethod): Promise<never> {
  return answer(request) as never;
}

function answer(request: tl.RpcMethod): unknown {
  switch (request._) {
    case "users.getUsers":
      return [users[0]];
    case "messages.getDialogs": {
      const order = [...history.entries()]
        .map(([chat, list]) => ({ chat, top: list.at(-1)! }))
        .sort((a, b) => b.top.date - a.top.date);
      const dialogs: tl.RawDialog[] = order.slice(0, request.limit).map(({ chat, top }) => ({
        _: "dialog",
        peer: peerOf(chat),
        topMessage: top.id,
        readInboxMaxId: read.get(chat) ?? 0,
        readOutboxMaxId: 0,
        unreadCount: (history.get(chat) ?? []).filter((m) => !m.out && m.id > (read.get(chat) ?? 0)).length,
        unreadMentionsCount: 0,
        unreadReactionsCount: 0,
        unreadPollVotesCount: 0,
        notifySettings: { _: "peerNotifySettings" },
      }));
      return { _: "messages.dialogsSlice", count: order.length, dialogs, messages: order.map((o) => o.top), users, chats };
    }
    case "messages.getHistory": {
      const list = history.get(chatOf(request.peer)) ?? [];
      const older = request.offsetId ? list.filter((m) => m.id < request.offsetId) : list;
      return slice(older.slice(-request.limit).reverse(), list.length);
    }
    case "messages.search": {
      const list = history.get(chatOf(request.peer)) ?? [];
      const hits = list.filter((m) => m._ === "message" && m.message.toLowerCase().includes(request.q.toLowerCase()));
      return slice(hits.reverse().slice(0, request.limit), hits.length);
    }
    case "messages.searchGlobal": {
      const hits = [...history.values()].flat().filter((m) => m._ === "message" && m.message.toLowerCase().includes(request.q.toLowerCase()));
      hits.sort((a, b) => b.date - a.date);
      return slice(hits.slice(0, request.limit), hits.length);
    }
    case "contacts.resolveUsername": {
      const u = users.find((x) => x.username?.toLowerCase() === request.username.toLowerCase());
      if (u) return { _: "contacts.resolvedPeer", peer: { _: "peerUser", userId: u.id }, users: [u], chats: [] };
      const c = chats.find((x) => x._ === "channel" && x.username?.toLowerCase() === request.username.toLowerCase()) as tl.RawChannel | undefined;
      if (c) return { _: "contacts.resolvedPeer", peer: { _: "peerChannel", channelId: c.id }, users: [], chats: [c] };
      throw rpcError(400, "USERNAME_NOT_OCCUPIED");
    }
    case "messages.sendMessage": {
      const chat = chatOf(request.peer);
      const id = nextId++;
      const message: tl.RawMessage = {
        _: "message", id, out: true, peerId: peerOf(chat), fromId: { _: "peerUser", userId: SELF }, date: Math.floor(Date.now() / 1000),
        message: request.message,
        ...(request.replyTo?._ === "inputReplyToMessage" ? { replyTo: { _: "messageReplyHeader", replyToMsgId: request.replyTo.replyToMsgId } } : {}),
      };
      const list = history.get(chat) ?? [];
      list.push(message);
      history.set(chat, list);
      return {
        _: "updates",
        updates: [
          { _: "updateMessageID", id, randomId: request.randomId },
          { _: chat < -CHANNEL_BASE ? "updateNewChannelMessage" : "updateNewMessage", message, pts: id, ptsCount: 1 },
        ],
        users,
        chats,
        date: message.date,
        seq: 0,
      };
    }
    case "messages.readHistory":
      read.set(chatOf(request.peer), request.maxId);
      return { _: "messages.affectedMessages", pts: 1, ptsCount: 1 };
    case "channels.readHistory": {
      const ch = request.channel;
      if (ch._ !== "inputChannel") throw rpcError(400, "CHANNEL_INVALID");
      read.set(chatOf({ _: "inputPeerChannel", channelId: ch.channelId, accessHash: ch.accessHash }), request.maxId);
      return true;
    }
    default:
      throw rpcError(400, `METHOD_NOT_FAKED_${request._}`);
  }
}

// ---------- fake sign-in, for the login page tests ----------

/** The fake account has two-step verification with this password. */
export const FAKE_2FA_PASSWORD = "hunter2";
export const FAKE_PHONE_CODE = "12345";

const SRP_P = BigInt(
  "0xe08e00e019861b3828a70f6f7002b9d22378ab48ab192b14bc0860e8c67cf64f1d88dde169ed4ac4dc8339c0eecc69672e2fb58cd62856f8cc55cda88976bdb33853a31554b1cfd450c55a278144df8b3cb8a45912edd18f1440fe8615741d6342483d9cd177bc5eddc8f0f00f0db92b554594e96ca9a64da56eebedf61aecd26065b99a471d1ded5a43a85d792dd966f1902a94ea9c4c12ae831af5788c4137f20710f4a0d28ef09a5dc2703de712a645beb4252da9162e711712d92dc0f357fc702ec8bc46040dbc63a822b96299b18274135bf82677051b8ff4c49f90aeeacc69a39b69dfcb55fac5bd9e574fdf7d288f0fe86c8f9db167ee0a79f8838437",
);
const SRP_G = 3;
const SALT1 = new Uint8Array(8).fill(7);
const SALT2 = new Uint8Array(16).fill(9);

function toBytes(n: bigint, len = 256): Uint8Array {
  const out = new Uint8Array(len);
  for (let i = len - 1; i >= 0; i--) {
    out[i] = Number(n & 0xffn);
    n >>= 8n;
  }
  return out;
}
function fromBytes(b: Uint8Array): bigint {
  let n = 0n;
  for (const x of b) n = (n << 8n) | BigInt(x);
  return n;
}
function modPow(base: bigint, exp: bigint, mod: bigint): bigint {
  let r = 1n;
  base %= mod;
  while (exp > 0n) {
    if (exp & 1n) r = (r * base) % mod;
    base = (base * base) % mod;
    exp >>= 1n;
  }
  return r;
}
function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) (out.set(p, o), (o += p.length));
  return out;
}
async function sha256(...parts: Uint8Array[]): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", concat(...parts)));
}

/** The server side of Telegram's SRP check (https://core.telegram.org/api/srp). */
class FakeSrp {
  private v: bigint | undefined;
  private b = 0n;
  private B: Uint8Array = new Uint8Array();

  private async verifier(): Promise<bigint> {
    if (this.v !== undefined) return this.v;
    const sh = (data: Uint8Array, salt: Uint8Array) => sha256(salt, data, salt);
    const ph1 = await sh(await sh(new TextEncoder().encode(FAKE_2FA_PASSWORD), SALT1), SALT2);
    const key = await crypto.subtle.importKey("raw", ph1, "PBKDF2", false, ["deriveBits"]);
    const bits = new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", salt: SALT1, iterations: 100_000, hash: "SHA-512" }, key, 512));
    const x = fromBytes(await sh(bits, SALT2));
    this.v = modPow(BigInt(SRP_G), x, SRP_P);
    return this.v;
  }

  async params(): Promise<unknown> {
    const v = await this.verifier();
    const k = fromBytes(await sha256(toBytes(SRP_P), toBytes(BigInt(SRP_G))));
    this.b = fromBytes(crypto.getRandomValues(new Uint8Array(256)));
    this.B = toBytes((k * v + modPow(BigInt(SRP_G), this.b, SRP_P)) % SRP_P);
    return {
      _: "account.password",
      hasPassword: true,
      hint: "the usual one",
      currentAlgo: {
        _: "passwordKdfAlgoSHA256SHA256PBKDF2HMACSHA512iter100000SHA256ModPow",
        salt1: SALT1, salt2: SALT2, g: SRP_G, p: toBytes(SRP_P),
      },
      srpB: this.B,
      srpId: Long.fromInt(42),
      newAlgo: { _: "passwordKdfAlgoUnknown" },
      newSecureAlgo: { _: "securePasswordKdfAlgoUnknown" },
      secureRandom: new Uint8Array(32),
    };
  }

  async check(A: Uint8Array, M1: Uint8Array): Promise<boolean> {
    if (this.B.length === 0) return false;
    const v = await this.verifier();
    const u = fromBytes(await sha256(A, this.B));
    const S = modPow((fromBytes(A) * modPow(v, u, SRP_P)) % SRP_P, this.b, SRP_P);
    const K = await sha256(toBytes(S));
    const hp = await sha256(toBytes(SRP_P));
    const hg = await sha256(toBytes(BigInt(SRP_G)));
    const expected = await sha256(hp.map((x, i) => x ^ hg[i]!), await sha256(SALT1), await sha256(SALT2), A, this.B, K);
    this.B = new Uint8Array(); // one check per set of parameters
    return expected.length === M1.length && expected.every((x, i) => x === M1[i]);
  }
}

/**
 * A fake Telegram for the sign-in steps. The QR code counts as scanned shortly after it is shown,
 * and the account then asks for its two-step password. The phone code is FAKE_PHONE_CODE.
 */
export function fakeLoginCall(onScanned: () => void): (request: tl.RpcMethod) => Promise<any> {
  const srp = new FakeSrp();
  let exported = 0;
  const authorization = { _: "auth.authorization", user: users[0] };
  return async (request) => {
    switch (request._) {
      case "auth.exportLoginToken":
        exported++;
        if (exported === 1) {
          setTimeout(onScanned, 300);
          return { _: "auth.loginToken", expires: Math.floor(Date.now() / 1000) + 30, token: new TextEncoder().encode("fake-login-token") };
        }
        throw rpcError(401, "SESSION_PASSWORD_NEEDED");
      case "auth.sendCode":
        return { _: "auth.sentCode", type: { _: "auth.sentCodeTypeApp", length: 5 }, phoneCodeHash: "fake-hash" };
      case "auth.signIn":
        if (request.phoneCodeHash !== "fake-hash" || request.phoneCode !== FAKE_PHONE_CODE) throw rpcError(400, "PHONE_CODE_INVALID");
        throw rpcError(401, "SESSION_PASSWORD_NEEDED");
      case "account.getPassword":
        return srp.params();
      case "auth.checkPassword": {
        const p = request.password;
        if (p._ !== "inputCheckPasswordSRP" || !(await srp.check(p.A, p.M1))) throw rpcError(400, "PASSWORD_HASH_INVALID");
        return authorization;
      }
      default:
        throw rpcError(400, `METHOD_NOT_FAKED_${request._}`);
    }
  };
}
