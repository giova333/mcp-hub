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
