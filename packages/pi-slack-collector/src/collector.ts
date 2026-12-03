import type { QueuedEvent } from "../../pi-eventloop/extensions/queue.ts";

export type Chat = { title: string; type: string };

export type Message = {
  id: string;
  chatID: string;
  accountID: string;
  senderID?: string;
  senderName?: string;
  timestamp?: string;
  editedTimestamp?: string;
  type?: string;
  text?: string;
  isSender?: boolean;
  isDeleted?: boolean;
  mentions?: string[];
  linkedMessageID?: string;
};

export const excerptLimit = 500;

export class Seen {
  private ids = new Set<string>();
  private limit: number;
  constructor(limit = 10_000) {
    this.limit = limit;
  }
  add(id: string) {
    if (this.ids.has(id)) return false;
    this.ids.add(id);
    if (this.ids.size > this.limit) this.ids.delete(this.ids.values().next().value!);
    return true;
  }
}

export function mention(message: Message, self: Set<string>) {
  if (!Array.isArray(message.mentions) || !self.size) return "unknown";
  if (message.mentions.some((id) => self.has(id))) return "yes";
  if (message.mentions.some((id) => id === "@room")) return "room";
  return "no";
}

export function toEvent(
  message: Message,
  chat: Chat | undefined,
  self: Set<string>,
  since: number,
  seen: Seen,
): QueuedEvent | undefined {
  const own =
    message.isSender === true || (message.senderID !== undefined && self.has(message.senderID));
  if (own && message.senderID) self.add(message.senderID);
  const time = Date.parse(message.timestamp ?? "");
  if (!seen.add(`${message.chatID}\0${message.id}`)) return;
  if (own || message.isDeleted || message.editedTimestamp || !(time >= since)) return;
  const text = message.text ?? "";
  return {
    id: `slack:${message.chatID}:${message.id}`,
    kind: "work",
    source: "slack",
    content: JSON.stringify({
      chat: chat?.title ?? "unknown",
      chatType: chat?.type === "single" ? "dm" : chat ? "channel" : "unknown",
      sender: message.senderName ?? message.senderID ?? "unknown",
      mentionsMe: mention(message, self),
      threadReply: Boolean(message.linkedMessageID),
      at: message.timestamp,
      messageType: message.type,
      text: text.length > excerptLimit ? `${text.slice(0, excerptLimit)}…` : text,
      open: {
        focus: "POST http://127.0.0.1:23373/v1/focus",
        chatID: message.chatID,
        messageID: message.id,
      },
    }),
  };
}

export const backoff = { initialMs: 1000, multiplier: 2, jitterFactor: 0.2, maximumMs: 300_000 };

export function reconnectDelay(failures: number, random = Math.random()) {
  if (failures <= 0) return 0;
  const delay = backoff.initialMs * backoff.multiplier ** (failures - 1);
  return Math.round(Math.min(delay * (1 - backoff.jitterFactor * random), backoff.maximumMs));
}

export class Health {
  private failingSince: number | undefined;
  private reported = false;
  private graceMs: number;
  constructor(graceMs = 300_000) {
    this.graceMs = graceMs;
  }

  failure(reason: string, now = Date.now()): QueuedEvent | undefined {
    this.failingSince ??= now;
    if (this.reported || now - this.failingSince < this.graceMs) return;
    this.reported = true;
    return {
      id: `slack:collector:down:${now}`,
      kind: "work",
      source: "slack",
      content: `Slack collector has been failing since ${new Date(this.failingSince).toISOString()}: ${reason}. Messages sent meanwhile are not collected. This is reported once; a recovery event follows when it reconnects.`,
    };
  }

  success(now = Date.now()): QueuedEvent | undefined {
    const since = this.failingSince;
    const reported = this.reported;
    this.failingSince = undefined;
    this.reported = false;
    if (!reported) return;
    return {
      id: `slack:collector:up:${now}`,
      kind: "work",
      source: "slack",
      content: `Slack collector recovered. Messages between ${new Date(since!).toISOString()} and ${new Date(now).toISOString()} were not collected; check Slack directly for that window.`,
    };
  }
}
