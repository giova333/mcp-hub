#!/usr/bin/env node
/**
 * Signs in to your Telegram account once, on your own computer, and gives you the session
 * string the hub needs as the TELEGRAM_SESSION secret.
 *
 *   npm install
 *   npm run telegram:login
 *
 * It asks for your api_id and api_hash (my.telegram.org), your phone number, the login code
 * Telegram sends to your Telegram app, and your two-step verification password if you have one.
 * Nothing is sent anywhere except to Telegram. If the GitHub CLI (gh) is installed and signed in,
 * it can save the three secrets to this repository for you; otherwise it prints them.
 *
 * The session string is a full login to your account. Keep it only in GitHub secrets, and don't
 * use it in any other app: Telegram may end a session that is used from two places at once.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
import { MemoryStorage, TelegramClient, WebCryptoProvider, WebPlatform, WebSocketTransport } from "@mtcute/web";

if (typeof WebSocket === "undefined") {
  console.error("This script needs Node.js 22 or newer (it uses the built-in WebSocket).");
  process.exit(1);
}

class NodePlatform extends WebPlatform {
  getDeviceModel() {
    return "mcp-hub";
  }
  isOnline() {
    return true;
  }
  onNetworkChanged() {
    return () => {};
  }
}

const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
let muted = false;
const write = rl._writeToOutput?.bind(rl);
if (write) rl._writeToOutput = (s) => (muted && !s.includes("\n") ? undefined : write(s));

function ask(question, { hidden = false } = {}) {
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      if (hidden) process.stdout.write("\n");
      muted = false;
      resolve(answer.trim());
    });
    muted = hidden;
  });
}

const apiId = Number(process.env.TELEGRAM_API_ID || (await ask("api_id (from my.telegram.org): ")));
const apiHash = process.env.TELEGRAM_API_HASH || (await ask("api_hash (hidden): ", { hidden: true }));
if (!Number.isInteger(apiId) || apiId <= 0 || !/^[0-9a-f]{32}$/i.test(apiHash)) {
  console.error("api_id must be a number and api_hash 32 hex characters, both from my.telegram.org → API development tools.");
  process.exit(1);
}

const require = createRequire(import.meta.url);
const client = new TelegramClient({
  apiId,
  apiHash,
  storage: new MemoryStorage(),
  crypto: new WebCryptoProvider({ wasmInput: new WebAssembly.Module(readFileSync(require.resolve("@mtcute/wasm/mtcute.wasm"))) }),
  transport: new WebSocketTransport(),
  platform: new NodePlatform(),
  initConnectionOptions: { appVersion: "1.0" },
  disableUpdates: true,
  logLevel: 1,
});

let session;
try {
  const me = await client.start({
    phone: () => ask("Phone number, with country code (+380…): "),
    code: () => ask("Login code from your Telegram app: "),
    password: () => ask("Two-step verification password (hidden): ", { hidden: true }),
    codeSentCallback: (sent) => console.log(`Telegram sent the code (${sent.type}).`),
    invalidCodeCallback: (type) => console.log(type === "code" ? "That code didn't work, try again." : "Wrong password, try again."),
  });
  session = await client.exportSession();
  console.log(`\nSigned in as ${[me.firstName, me.lastName].filter(Boolean).join(" ")}${me.username ? ` (@${me.username})` : ""}.`);
} catch (e) {
  console.error(`\nSign-in failed: ${e?.message ?? e}`);
  rl.close();
  await client.destroy().catch(() => {});
  process.exit(1);
}
// Close the connection but stay signed in: the hub uses this session from now on.
await client.destroy().catch(() => {});

const secrets = { TELEGRAM_API_ID: String(apiId), TELEGRAM_API_HASH: apiHash, TELEGRAM_SESSION: session };
const gh = spawnSync("gh", ["auth", "status"], { stdio: "ignore" });
if (gh.status === 0 && (await ask("\nSave TELEGRAM_API_ID, TELEGRAM_API_HASH and TELEGRAM_SESSION to this repo's GitHub secrets with gh? [y/N] ")).toLowerCase().startsWith("y")) {
  for (const [name, value] of Object.entries(secrets)) {
    const r = spawnSync("gh", ["secret", "set", name], { input: value, stdio: ["pipe", "inherit", "inherit"] });
    if (r.status !== 0) {
      console.error(`Couldn't save ${name}. Add it by hand: GitHub → Settings → Secrets and variables → Actions.`);
      process.exit(1);
    }
  }
  console.log("Saved. Run the deploy workflow (or push to main) to turn the Telegram connector on.");
} else {
  console.log("\nAdd these as repository secrets (GitHub → Settings → Secrets and variables → Actions):");
  console.log(`\nTELEGRAM_API_ID\n${apiId}\n\nTELEGRAM_API_HASH\n${apiHash}\n\nTELEGRAM_SESSION\n${session}\n`);
  console.log("The session string is a full login to your Telegram account: paste it only into GitHub secrets, then clear this terminal.");
}
rl.close();
