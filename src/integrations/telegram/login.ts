/**
 * Signing in to Telegram from the hub's own login page, so no computer is needed.
 *
 * The flow runs inside the Durable Object, step by step, as the page calls it:
 * - QR: auth.exportLoginToken gives a token the page shows as a QR code. You scan it in the
 *   Telegram app (Settings → Devices → Link Desktop Device). Telegram then sends updateLoginToken
 *   on the same connection, and exporting again returns the authorization (or a DC to move to).
 * - Phone: auth.sendCode, then auth.signIn with the code Telegram sends you.
 * - Either way, an account with two-step verification answers SESSION_PASSWORD_NEEDED, and the
 *   page asks for that password (checked with SRP, so the password itself never reaches Telegram).
 *
 * The codes, the password and the resulting session only travel between your browser, the
 * Worker and Telegram. The session is kept in the Durable Object's storage.
 */
import type { tl } from "@mtcute/core";
import qrcode from "qrcode-generator";

export type LoginStage = "start" | "qr" | "code" | "password" | "done";

export interface LoginView {
  stage: LoginStage;
  /** SVG markup of the QR code to scan, while stage is "qr". */
  qr_svg?: string;
  qr_expires_in?: number;
  /** Where Telegram sent the code, while stage is "code". */
  code_sent_to?: string;
  /** The two-step verification hint the account owner set, while stage is "password". */
  hint?: string;
  error?: string;
  /** The account that was linked, once stage is "done". */
  account?: string;
}

/** What the flow needs from a Telegram connection. The real one wraps mtcute; tests use a fake. */
export interface LoginBackend {
  apiId: number;
  apiHash: string;
  call(request: tl.RpcMethod): Promise<any>;
  changePrimaryDc(dcId: number): Promise<void>;
  computeSrp(password: tl.account.RawPassword, plain: string): Promise<tl.TypeInputCheckPasswordSRP>;
  /** Called with the authorization Telegram returned; resolves to the session string. */
  sessionFor(auth: tl.auth.RawAuthorization): Promise<string>;
  /** Calls `fn` when Telegram says the QR code was scanned. */
  onScanned(fn: () => void): void;
  destroy(): Promise<void>;
}

export interface LinkedUser {
  id: number;
  name: string;
  username: string | null;
}

/** Text of an RPC error (mtcute's RpcError and the fake's errors carry it in `text`). */
export function rpcText(e: unknown): string {
  if (typeof e === "object" && e && "text" in e) return String((e as { text: unknown }).text);
  return e instanceof Error ? e.message : String(e);
}

function loginError(e: unknown): string {
  const code = rpcText(e);
  if (code === "PASSWORD_HASH_INVALID") return "Wrong two-step verification password. Try again.";
  if (code === "PHONE_CODE_INVALID") return "Wrong code. Check it and try again.";
  if (code === "PHONE_CODE_EXPIRED") return "This code expired. Start again to get a new one.";
  if (code === "PHONE_CODE_EMPTY") return "Enter the code Telegram sent you.";
  if (/PHONE_NUMBER_INVALID|PHONE_NUMBER_UNOCCUPIED/.test(code)) return "Telegram doesn't know this phone number. Use the international format, like +380…";
  if (code === "PHONE_NUMBER_BANNED") return "Telegram has banned this phone number.";
  if (/API_ID_INVALID|API_ID_PUBLISHED_FLOOD/.test(code)) {
    return "Telegram doesn't accept TELEGRAM_API_ID and TELEGRAM_API_HASH. Check both on my.telegram.org, update the GitHub secrets and run the workflow.";
  }
  const flood = /FLOOD_WAIT_?(\d+)?/.exec(code);
  if (flood) return `Telegram asks to wait${flood[1] ? ` ${flood[1]} seconds` : " a while"} before trying again.`;
  return `Telegram answered: ${code}`;
}

function base64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** A QR code as a self-contained SVG, black on white with a quiet zone. */
export function qrSvg(text: string): string {
  const qr = qrcode(0, "M");
  qr.addData(text);
  qr.make();
  const n = qr.getModuleCount();
  const margin = 4;
  let path = "";
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) if (qr.isDark(r, c)) path += `M${c + margin} ${r + margin}h1v1h-1z`;
  }
  const size = n + margin * 2;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" width="264" height="264" shape-rendering="crispEdges" role="img" aria-label="QR code"><rect width="100%" height="100%" fill="#fff"/><path d="${path}" fill="#000"/></svg>`;
}

function describeCodeType(type: tl.auth.TypeSentCodeType | undefined): string {
  switch (type?._) {
    case "auth.sentCodeTypeApp":
      return "your Telegram app";
    case "auth.sentCodeTypeSms":
    case "auth.sentCodeTypeSmsWord":
    case "auth.sentCodeTypeSmsPhrase":
      return "an SMS";
    case "auth.sentCodeTypeCall":
    case "auth.sentCodeTypeFlashCall":
    case "auth.sentCodeTypeMissedCall":
      return "a phone call";
    case "auth.sentCodeTypeEmailCode":
      return "your login email";
    case "auth.sentCodeTypeFragmentSms":
      return "Fragment";
    default:
      return "Telegram";
  }
}

/** One sign-in attempt. Steps run one at a time, in the order the page sends them. */
export class LoginFlow {
  private stage: LoginStage = "start";
  private qrUrl = "";
  private qrExpires = 0;
  private scanned = false;
  private phone = "";
  private phoneCodeHash = "";
  private codeSentTo = "";
  private hint = "";
  private account = "";
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly backend: LoginBackend,
    private readonly linked: (session: string, user: LinkedUser) => Promise<void>,
  ) {
    backend.onScanned(() => {
      this.scanned = true;
    });
  }

  get finished(): boolean {
    return this.stage === "done";
  }

  /** Runs one step and returns what the page should show next. */
  step(action: string, input: Record<string, unknown>): Promise<LoginView> {
    const run = this.chain.then(() => this.doStep(action, input));
    this.chain = run.catch(() => {});
    return run;
  }

  view(error?: string): LoginView {
    const v: LoginView = { stage: this.stage };
    if (this.stage === "qr") {
      v.qr_svg = qrSvg(this.qrUrl);
      v.qr_expires_in = Math.max(0, Math.round((this.qrExpires - Date.now()) / 1000));
    }
    if (this.stage === "code") v.code_sent_to = this.codeSentTo;
    if (this.stage === "password" && this.hint) v.hint = this.hint;
    if (this.stage === "done") v.account = this.account;
    if (error) v.error = error;
    return v;
  }

  private async doStep(action: string, input: Record<string, unknown>): Promise<LoginView> {
    if (this.stage === "done") return this.view();
    try {
      switch (action) {
        case "view":
          return this.view();
        case "qr":
          this.stage = "qr";
          return await this.exportToken();
        case "poll":
          if (this.stage !== "qr") return this.view();
          // Export again once Telegram says the code was scanned, or just before it expires.
          if (this.scanned || Date.now() > this.qrExpires - 3000) return await this.exportToken();
          return this.view();
        case "phone":
          return await this.sendCode(String(input.phone ?? ""));
        case "code":
          if (this.stage !== "code") return this.view("Ask for a code first.");
          return await this.signIn(String(input.code ?? ""));
        case "password":
          if (this.stage !== "password") return this.view("Telegram isn't asking for a password now.");
          return await this.checkPassword(String(input.password ?? ""));
        case "restart":
          this.stage = "start";
          return this.view();
        default:
          return this.view(`Unknown step: ${action}`);
      }
    } catch (e) {
      const code = rpcText(e);
      if (code === "SESSION_PASSWORD_NEEDED") return await this.askPassword();
      if (code === "AUTH_TOKEN_EXPIRED" && this.stage === "qr") return await this.exportToken();
      if (code === "PHONE_CODE_EXPIRED") this.stage = "start";
      return this.view(loginError(e));
    }
  }

  private async exportToken(): Promise<LoginView> {
    this.scanned = false;
    const res = await this.backend.call({
      _: "auth.exportLoginToken",
      apiId: this.backend.apiId,
      apiHash: this.backend.apiHash,
      exceptIds: [],
    });
    switch (res._) {
      case "auth.loginToken":
        this.qrUrl = `tg://login?token=${base64url(res.token)}`;
        this.qrExpires = res.expires * 1000;
        return this.view();
      case "auth.loginTokenMigrateTo": {
        // The account lives in another data center: import the token there.
        await this.backend.changePrimaryDc(res.dcId);
        const imported = await this.backend.call({ _: "auth.importLoginToken", token: res.token });
        if (imported._ !== "auth.loginTokenSuccess") return this.exportToken();
        return this.finish(imported.authorization);
      }
      case "auth.loginTokenSuccess":
        return this.finish(res.authorization);
      default:
        return this.view(`Unexpected answer from Telegram: ${res._}`);
    }
  }

  private async sendCode(raw: string): Promise<LoginView> {
    const phone = raw.replace(/[^\d]/g, "");
    if (phone.length < 7) {
      this.stage = "start";
      return this.view("Enter your phone number in the international format, like +380…");
    }
    const res = await this.backend.call({
      _: "auth.sendCode",
      phoneNumber: phone,
      apiId: this.backend.apiId,
      apiHash: this.backend.apiHash,
      settings: { _: "codeSettings" },
    });
    if (res._ === "auth.sentCodeSuccess") return this.finish(res.authorization);
    if (res._ !== "auth.sentCode") {
      this.stage = "start";
      return this.view("Telegram wants this number signed in on an official app first. Use the QR code instead.");
    }
    this.phone = phone;
    this.phoneCodeHash = res.phoneCodeHash;
    this.codeSentTo = describeCodeType(res.type);
    this.stage = "code";
    return this.view();
  }

  private async signIn(raw: string): Promise<LoginView> {
    const code = raw.replace(/\s+/g, "");
    if (!code) return this.view("Enter the code Telegram sent you.");
    const res = await this.backend.call({
      _: "auth.signIn",
      phoneNumber: this.phone,
      phoneCodeHash: this.phoneCodeHash,
      phoneCode: code,
    });
    if (res._ !== "auth.authorization") {
      this.stage = "start";
      return this.view("This phone number has no Telegram account yet. Sign up in the Telegram app first.");
    }
    return this.finish(res);
  }

  private async askPassword(): Promise<LoginView> {
    this.stage = "password";
    try {
      const pw: tl.account.RawPassword = await this.backend.call({ _: "account.getPassword" });
      this.hint = pw.hint ?? "";
    } catch {
      this.hint = "";
    }
    return this.view();
  }

  private async checkPassword(password: string): Promise<LoginView> {
    if (!password) return this.view("Enter your two-step verification password.");
    // Each check needs fresh SRP parameters from Telegram.
    const pw: tl.account.RawPassword = await this.backend.call({ _: "account.getPassword" });
    const srp = await this.backend.computeSrp(pw, password);
    const res = await this.backend.call({ _: "auth.checkPassword", password: srp });
    return this.finish(res);
  }

  private async finish(auth: tl.auth.TypeAuthorization): Promise<LoginView> {
    if (auth._ !== "auth.authorization") return this.view("Telegram asked to sign up instead of signing in.");
    const user = auth.user;
    if (user._ !== "user") return this.view("Telegram didn't return the account.");
    const session = await this.backend.sessionFor(auth);
    const name = [user.firstName, user.lastName].filter(Boolean).join(" ") || "your account";
    const linkedUser: LinkedUser = { id: user.id, name, username: user.username ?? null };
    await this.linked(session, linkedUser);
    this.account = linkedUser.username ? `${name} (@${linkedUser.username})` : name;
    this.stage = "done";
    await this.backend.destroy().catch(() => {});
    return this.view();
  }

  async destroy(): Promise<void> {
    if (this.stage !== "done") await this.backend.destroy().catch(() => {});
  }
}
