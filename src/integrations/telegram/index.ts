/**
 * Telegram integration: your own account (not a bot), through MTProto, the protocol Telegram's
 * apps use. Lists chats, reads and searches messages, and sends messages as you.
 *
 * All Telegram traffic runs inside one Durable Object (see session.ts); the tools here only
 * forward to it. You link your account on the hub's login page (page.ts, login.ts) by QR code or
 * phone number; a TELEGRAM_SESSION secret made with scripts/telegram-login.mjs also works.
 */
import type { Env, Integration, IntegrationContext, ToolDef } from "../../types";
import { LOGIN_PAGE, MAX_TEXT } from "./api";
import { loginPageUrl, loginRoutes } from "./page";

export { TelegramSession } from "./session";

function session(ctx: IntegrationContext) {
  const ns = ctx.env.TELEGRAM;
  if (!ns) throw new Error("The TELEGRAM Durable Object binding is missing from wrangler.jsonc.");
  return ns.get(ns.idFromName("account"));
}

/** Puts the login page's real address into errors that point there. */
async function withLoginUrl<T>(ctx: IntegrationContext, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (message.includes(LOGIN_PAGE)) throw new Error(message.split(LOGIN_PAGE).join(loginPageUrl(ctx)));
    throw e;
  }
}

const chatProp = {
  type: "string",
  description:
    'The chat: its id from telegram_list_chats (e.g. "123456789" or "-1001234567890"), @username, a t.me link, ' +
    'its title (or part of it), or "me" for Saved Messages.',
};

const tools: ToolDef[] = [
  {
    name: "list_chats",
    title: "List Telegram chats",
    description:
      "Your Telegram chat list, most recent first: each chat's id, title, type, unread count and last message. " +
      "Use the id to read or send in a chat.",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "integer", description: "How many chats (1-100, default 30)." },
        unread_only: { type: "boolean", description: "Only chats with unread messages." },
        query: { type: "string", description: "Only chats whose title or username contains this text." },
        archived: { type: "boolean", description: "Show the archived chats instead." },
      },
      additionalProperties: false,
    },
    readOnly: true,
    run: (args, ctx) => withLoginUrl(ctx, () => session(ctx).listChats(args, ctx.timezone)),
  },
  {
    name: "read_messages",
    title: "Read a Telegram chat",
    description:
      "Recent messages in one chat, oldest first, with sender, time, text, media and what each replies to. " +
      "Reading doesn't mark the chat as read unless mark_as_read is true.",
    inputSchema: {
      type: "object",
      properties: {
        chat: chatProp,
        limit: { type: "integer", description: "How many messages (1-100, default 30)." },
        before_id: { type: "integer", description: "Only messages older than this message id, to page back." },
        mark_as_read: { type: "boolean", description: "Mark the chat as read up to the newest message shown." },
      },
      required: ["chat"],
      additionalProperties: false,
    },
    readOnly: true,
    run: (args, ctx) => withLoginUrl(ctx, () => session(ctx).readMessages(args, ctx.timezone)),
  },
  {
    name: "search_messages",
    title: "Search Telegram messages",
    description: "Finds messages containing the text, in one chat or across all your chats, newest first.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Text to look for." },
        chat: { ...chatProp, description: `Optional. ${chatProp.description} Leave out to search all chats.` },
        from: { type: "string", description: "Only messages on or after this date, YYYY-MM-DD." },
        to: { type: "string", description: "Only messages on or before this date, YYYY-MM-DD." },
        limit: { type: "integer", description: "How many messages (1-100, default 20)." },
      },
      required: ["query"],
      additionalProperties: false,
    },
    readOnly: true,
    run: (args, ctx) => withLoginUrl(ctx, () => session(ctx).searchMessages(args, ctx.timezone)),
  },
  {
    name: "send_message",
    title: "Send a Telegram message",
    description:
      "Sends a text message as the user, optionally as a reply to a message id. It goes out from their own account " +
      "and can't be unsent from here: show the user the exact text and the chat, and send only after they say yes.",
    inputSchema: {
      type: "object",
      properties: {
        chat: chatProp,
        text: { type: "string", description: `The message, up to ${MAX_TEXT} characters, sent exactly as given.` },
        reply_to: { type: "integer", description: "Optional id of the message to reply to." },
      },
      required: ["chat", "text"],
      additionalProperties: false,
    },
    readOnly: false,
    run: (args, ctx) => withLoginUrl(ctx, () => session(ctx).sendMessage(args, ctx.timezone)),
  },
  {
    name: "status",
    title: "Telegram connection status",
    description: "Checks that the Telegram session works and shows which account it's signed in to.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    readOnly: true,
    run: (_args, ctx) => withLoginUrl(ctx, () => session(ctx).status(ctx.timezone)),
  },
];

export const telegram: Integration = {
  id: "telegram",
  title: "Telegram",
  summary:
    "The user's own Telegram account: chat list, reading and searching messages, and sending messages as the user. " +
    "Times are in the user's time zone. A sent message goes out in the user's name, so confirm the exact text and chat with them first.",
  // The session itself is optional: without it the tools point to the login page.
  isConfigured: (env: Env) => !!env.TELEGRAM && (env.TELEGRAM_FAKE_API === "1" || !!(env.TELEGRAM_API_ID && env.TELEGRAM_API_HASH)),
  tools,
  routes: loginRoutes,
};
