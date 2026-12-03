import { execFileSync } from "node:child_process";
import { enqueue, latest } from "../../pi-eventloop/extensions/queue.ts";
import { connectedEvent, failedEvent, messageEvent, type Chat, type Message } from "./bridge.ts";

const origin = "http://127.0.0.1:23373";
const startedAt = Date.now();
const chats = new Map<string, Chat>();

function fail(reason: string): never {
  const id = latest("beeper:state:connected:");
  enqueue(failedEvent(id?.slice("beeper:state:connected:".length), reason, new Date()));
  console.error(`${new Date().toISOString()} ${reason}`);
  process.exit(1);
}

let bearer = "";
try {
  bearer = execFileSync(
    "/usr/bin/security",
    ["find-generic-password", "-a", process.env.USER ?? "", "-s", "beeper-desktop-api", "-w"],
    { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] },
  ).trim();
} catch {
  fail("Beeper Desktop API token is missing from the login keychain");
}

async function get(path: string) {
  const response = await fetch(origin + path, {
    headers: { Authorization: `Bearer ${bearer}` },
    signal: AbortSignal.timeout(10_000),
  }).catch(() => fail("Beeper Desktop is not reachable"));
  if (!response.ok)
    fail(`Beeper Desktop API returned ${response.status} for ${path.split("?")[0]}`);
  return response.json();
}

async function chat(id: string) {
  if (!chats.has(id)) {
    const value = (await get(`/v1/chats/${encodeURIComponent(id)}`)) as Chat;
    chats.set(id, { title: value.title, network: value.network });
  }
  return chats.get(id);
}

async function accounts() {
  const list = (await get("/v1/accounts")) as { accountID: string; status?: string }[];
  const down = list.find(({ status }) => status !== "connected");
  if (down) fail(`account ${down.accountID} status is ${down.status}`);
}

await accounts();
const ws = new WebSocket(`${origin.replace("http", "ws")}/v1/ws`, {
  headers: { Authorization: `Bearer ${bearer}` },
} as unknown as string[]);
let work = Promise.resolve();
ws.addEventListener("message", (frame) => {
  if (typeof frame.data !== "string") return;
  const event = JSON.parse(frame.data) as { type?: string; entries?: Message[]; message?: string };
  if (event.type === "ready")
    ws.send(JSON.stringify({ type: "subscriptions.set", requestID: "all", chatIDs: ["*"] }));
  else if (event.type === "subscriptions.updated") enqueue(connectedEvent(new Date()));
  else if (event.type === "error") fail(`Beeper WebSocket error: ${event.message ?? "unknown"}`);
  else if (event.type === "message.upserted")
    for (const message of event.entries ?? [])
      if (!(Date.parse(message.timestamp ?? "") < startedAt))
        work = work.then(async () => enqueue(messageEvent(message, await chat(message.chatID))));
});
ws.addEventListener("close", (event) => fail(`WebSocket closed (${event.code})`));
setInterval(accounts, 60_000);
