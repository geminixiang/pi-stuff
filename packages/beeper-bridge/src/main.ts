import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { port } from "../../mgrd/src/ingress.ts";
import {
  connectedEvent,
  failedEvent,
  lastConnected,
  messageEvent,
  rememberConnected,
  type Chat,
  type CloudEvent,
  type Message,
} from "./bridge.ts";

const origin = "http://127.0.0.1:23373";
const ingress = `http://127.0.0.1:${port}/events`;
const startedAt = Date.now();
const chats = new Map<string, Chat>();
const self = new Set<string>();
const connectedFile = join(homedir(), ".local", "share", "manager", "beeper-bridge-connected");
let connected = lastConnected(connectedFile);

async function post(event: CloudEvent) {
  const response = await fetch(ingress, {
    method: "POST",
    headers: { "Content-Type": "application/cloudevents+json" },
    body: JSON.stringify(event),
    signal: AbortSignal.timeout(10_000),
  });
  if (response.status === 400) {
    console.error(
      `${new Date().toISOString()} mgrd rejected ${event.id}: ${await response.text()}`,
    );
    return;
  }
  if (response.status !== 200 && response.status !== 201)
    throw new Error(`mgrd answered ${response.status}: ${await response.text()}`);
}

async function fail(reason: string): Promise<never> {
  console.error(`${new Date().toISOString()} ${reason}`);
  await post(failedEvent(connected, reason, new Date())).catch((error: unknown) =>
    console.error(`${new Date().toISOString()} ${String(error)}`),
  );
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
  await fail("Beeper Desktop API token is missing from the login keychain");
}

async function get(path: string) {
  const response = await fetch(origin + path, {
    headers: { Authorization: `Bearer ${bearer}` },
    signal: AbortSignal.timeout(10_000),
  }).catch(() => fail("Beeper Desktop is not reachable"));
  if (!response.ok)
    await fail(`Beeper Desktop API returned ${response.status} for ${path.split("?")[0]}`);
  return response.json();
}

async function chat(id: string) {
  if (!chats.has(id)) {
    const value = (await get(`/v1/chats/${encodeURIComponent(id)}`)) as Chat;
    chats.set(id, { title: value.title, network: value.network, type: value.type });
  }
  return chats.get(id);
}

async function accounts() {
  const list = (await get("/v1/accounts")) as {
    accountID: string;
    status?: string;
    user?: { id?: string };
  }[];
  for (const { user } of list) if (user?.id) self.add(user.id.toLowerCase());
  const down = list.find(({ status }) => status !== "connected");
  if (down) await fail(`account ${down.accountID} status is ${down.status}`);
}

await accounts();
const ws = new WebSocket(`${origin.replace("http", "ws")}/v1/ws`, {
  headers: { Authorization: `Bearer ${bearer}` },
} as unknown as string[]);
let work = Promise.resolve();
const send = (event: () => Promise<CloudEvent | undefined> | CloudEvent) => {
  work = work
    .then(async () => {
      const next = await event();
      if (next) await post(next);
    })
    .catch((error: unknown) => fail(`posting to mgrd failed: ${String(error)}`));
};
ws.addEventListener("message", (frame) => {
  if (typeof frame.data !== "string") return;
  const event = JSON.parse(frame.data) as { type?: string; entries?: Message[]; message?: string };
  if (event.type === "ready")
    ws.send(JSON.stringify({ type: "subscriptions.set", requestID: "all", chatIDs: ["*"] }));
  else if (event.type === "subscriptions.updated") {
    const state = connectedEvent(new Date());
    send(async () => {
      await post(state);
      connected = rememberConnected(connectedFile, state);
      return undefined;
    });
  } else if (event.type === "error")
    void fail(`Beeper WebSocket error: ${event.message ?? "unknown"}`);
  else if (event.type === "message.upserted")
    for (const message of event.entries ?? [])
      if (!(Date.parse(message.timestamp ?? "") < startedAt))
        send(async () => {
          const event = messageEvent(message, await chat(message.chatID), self);
          if (!event)
            console.error(
              `${new Date().toISOString()} skipping message ${message.id}: invalid timestamp`,
            );
          return event;
        });
});
ws.addEventListener("close", (event) => void fail(`WebSocket closed (${event.code})`));
setInterval(accounts, 60_000);
