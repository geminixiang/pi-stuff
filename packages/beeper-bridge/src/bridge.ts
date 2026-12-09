import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { isEventTime } from "../../mgrd/src/validation.ts";

export type Message = {
  id: string;
  chatID: string;
  accountID: string;
  senderName?: string;
  senderID?: string;
  timestamp?: string;
  text?: string;
  isSender?: boolean;
  mentions?: unknown;
};

export type Chat = { title?: string; network?: string; type?: string };

export const excerptLimit = 200;

const entities: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

export function plainText(html: string) {
  return html
    .replace(/<br\s*\/?>|<\/(p|div|li|blockquote|h\d)>/gi, " ")
    .replace(/<[^>]*>/g, "")
    .replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (match, name: string) =>
      name[0] === "#"
        ? String.fromCodePoint(
            Number(name[1] === "x" || name[1] === "X" ? `0${name.slice(1)}` : name.slice(1)),
          )
        : (entities[name.toLowerCase()] ?? match),
    );
}

export type CloudEvent = {
  specversion: "1.0";
  id: string;
  source: "beeper";
  type: string;
  time: string | undefined;
  subject?: string;
  network?: string;
  chattype?: string;
  sender?: string;
  mentionsme?: boolean;
  data: Record<string, unknown>;
};

const source = "beeper";

function mentioned(mentions: unknown, self: Set<string>) {
  if (!Array.isArray(mentions)) return false;
  return mentions.some((mention) => {
    const id =
      typeof mention === "string"
        ? mention
        : ((mention as { id?: unknown; userID?: unknown } | null)?.id ??
          (mention as { userID?: unknown } | null)?.userID);
    if (typeof id !== "string") return false;
    const lower = id.toLowerCase();
    return [...self].some((user) => lower === user || lower.includes(`_${user}:`));
  });
}

export function messageEvent(
  message: Message,
  chat: Chat | undefined,
  self: Set<string> = new Set(),
): CloudEvent | undefined {
  if (message.timestamp !== undefined && !isEventTime(message.timestamp)) return;
  const text = plainText(message.text ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return {
    specversion: "1.0",
    id: `${message.chatID}:${message.id}`,
    source,
    type: "com.beeper.message",
    time: message.timestamp,
    subject: chat?.title,
    network: chat?.network,
    chattype: chat?.type,
    sender: message.isSender ? "me" : (message.senderName ?? message.senderID),
    mentionsme: mentioned(message.mentions, self),
    data: {
      account: message.accountID,
      chat: message.chatID,
      message: message.id,
      excerpt: text.length > excerptLimit ? `${text.slice(0, excerptLimit)}…` : text,
    },
  };
}

export function connectedEvent(now: Date): CloudEvent {
  return {
    specversion: "1.0",
    id: `state:connected:${now.toISOString()}`,
    source,
    type: "com.beeper.bridge.connected",
    time: now.toISOString(),
    data: { note: "Messages sent since the previous beeper event may be missing." },
  };
}

export function failedEvent(
  connectedID: string | undefined,
  reason: string,
  now: Date,
): CloudEvent {
  return {
    specversion: "1.0",
    id: `state:failed:${connectedID ?? "never"}`,
    source,
    type: "com.beeper.bridge.failed",
    time: now.toISOString(),
    data: {
      reason,
      note: "The bridge restarts automatically; messages are not collected until a connected event follows.",
    },
  };
}

export function lastConnected(file: string) {
  try {
    return readFileSync(file, "utf8").trim() || undefined;
  } catch {
    return undefined;
  }
}

export function rememberConnected(file: string, event: CloudEvent) {
  const id = event.id.slice("state:connected:".length);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, id);
  return id;
}
