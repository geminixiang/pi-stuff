import { execFileSync } from "node:child_process";
import { enqueue, type QueuedEvent } from "../../pi-eventloop/extensions/queue.ts";
import { Health, Seen, reconnectDelay, toEvent, type Chat, type Message } from "./collector.ts";

const origin = "http://127.0.0.1:23373";
const healthyStatuses = new Set(["connected", "connecting", "backfilling"]);
const since = Date.now();
const seen = new Seen();
const health = new Health();
const chats = new Map<string, Chat>();
const self = new Set<string>();
let failures = 0;
let socket: WebSocket | undefined;
let watchdog: ReturnType<typeof setInterval> | undefined;

class Failure extends Error {}

function log(message: string) {
  console.error(`${new Date().toISOString()} ${message}`);
}

function send(event: QueuedEvent | undefined) {
  if (!event) return;
  enqueue(event);
  log(`enqueued ${event.id}`);
}

function token() {
  try {
    return execFileSync(
      "/usr/bin/security",
      ["find-generic-password", "-a", process.env.USER ?? "", "-s", "beeper-desktop-api", "-w"],
      { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
  } catch {
    throw new Failure("Beeper Desktop API token is missing from the login keychain");
  }
}

async function get(bearer: string, path: string) {
  let response: Response;
  try {
    response = await fetch(origin + path, {
      headers: { Authorization: `Bearer ${bearer}` },
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new Failure("Beeper Desktop API is unreachable (is Beeper Desktop running?)");
  }
  if (response.status === 401) throw new Failure("Beeper Desktop API rejected the token (401)");
  if (!response.ok) throw new Failure(`Beeper Desktop API returned ${response.status}`);
  return response.json();
}

async function slackAccount(bearer: string) {
  const accounts = (await get(bearer, "/v1/accounts")) as {
    accountID: string;
    network?: string;
    status?: string;
  }[];
  const slack = accounts.filter((account) => account.network?.toLowerCase() === "slack");
  if (slack.length !== 1)
    throw new Failure(`expected one Slack account in Beeper, found ${slack.length}`);
  if (!healthyStatuses.has(slack[0].status ?? ""))
    throw new Failure(`Slack account status is ${slack[0].status}`);
  return slack[0].accountID;
}

function remember(chat: {
  id: string;
  accountID?: string;
  title?: string;
  type?: string;
  participants?: { items?: { id: string; isSelf?: boolean }[] };
}) {
  chats.set(chat.id, { title: chat.title ?? "unknown", type: chat.type ?? "unknown" });
  for (const participant of chat.participants?.items ?? [])
    if (participant.isSelf) self.add(participant.id);
}

async function inventory(bearer: string, accountID: string) {
  let cursor: string | undefined;
  for (let page = 0; page < 100; page++) {
    const query = new URLSearchParams({ limit: "200", direction: "before", accountIDs: accountID });
    if (cursor) query.set("cursor", cursor);
    const response = await get(bearer, `/v1/chats?${query}`);
    for (const chat of response.items ?? []) remember(chat);
    if (!response.hasMore || !response.oldestCursor || response.oldestCursor === cursor) return;
    cursor = response.oldestCursor;
  }
}

function fail(reason: string) {
  failures++;
  send(health.failure(reason));
  const delay = reconnectDelay(failures);
  log(`${reason}; retrying in ${delay} ms`);
  setTimeout(() => void connect(), delay);
}

async function connect() {
  let bearer: string;
  let accountID: string;
  try {
    bearer = token();
    accountID = await slackAccount(bearer);
    await inventory(bearer, accountID);
  } catch (error) {
    if (!(error instanceof Failure)) throw error;
    return fail(error.message);
  }
  const ws = new WebSocket(`${origin.replace("http", "ws")}/v1/ws`, {
    headers: { Authorization: `Bearer ${bearer}` },
  } as unknown as string[]);
  socket = ws;
  let subscribed = false;
  let reason: string | undefined;
  const handshake = setTimeout(() => ws.close(), 15_000);
  ws.addEventListener("message", (frame) => {
    if (typeof frame.data !== "string") return;
    let event: {
      type?: string;
      entries?: Message[];
      chatID?: string;
      message?: string;
      code?: string;
    };
    try {
      event = JSON.parse(frame.data);
    } catch {
      return;
    }
    if (event.type === "ready") {
      ws.send(JSON.stringify({ type: "subscriptions.set", requestID: "all", chatIDs: ["*"] }));
    } else if (event.type === "subscriptions.updated") {
      subscribed = true;
      clearTimeout(handshake);
      failures = 0;
      log(`subscribed to ${chats.size} Slack chats`);
      send(health.success());
    } else if (event.type === "error") {
      log(`Beeper error ${event.code ?? ""} ${event.message ?? ""}`);
    } else if (event.type === "chat.upserted") {
      for (const chat of event.entries ?? []) {
        const value = chat as unknown as Parameters<typeof remember>[0];
        if (value.accountID === accountID) remember(value);
      }
    } else if (event.type === "message.upserted") {
      for (const message of event.entries ?? []) {
        if (message.accountID !== accountID || typeof message.id !== "string") continue;
        send(toEvent(message, chats.get(message.chatID), self, since, seen));
      }
    }
  });
  ws.addEventListener("error", () => {});
  ws.addEventListener("close", (event) => {
    clearTimeout(handshake);
    if (socket !== ws) return;
    socket = undefined;
    fail(
      reason ??
        (subscribed
          ? `WebSocket closed (${event.code})`
          : `WebSocket handshake failed (${event.code})`),
    );
  });
  clearInterval(watchdog);
  watchdog = setInterval(async () => {
    if (socket !== ws) return clearInterval(watchdog);
    try {
      await slackAccount(bearer);
    } catch (error) {
      if (!(error instanceof Failure) || socket !== ws) return;
      reason = error.message;
      ws.close();
    }
  }, 60_000);
}

for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => process.exit(0));
void connect();
