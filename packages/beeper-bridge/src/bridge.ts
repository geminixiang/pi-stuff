import type { QueuedEvent } from "../../pi-eventloop/extensions/queue.ts";

export type Message = {
  id: string;
  chatID: string;
  accountID: string;
  senderName?: string;
  senderID?: string;
  timestamp?: string;
  text?: string;
  isSender?: boolean;
};

export type Chat = { title?: string; network?: string };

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

export function messageEvent(message: Message, chat: Chat | undefined): QueuedEvent {
  const text = plainText(message.text ?? "")
    .replace(/\s+/g, " ")
    .trim();
  const sender = message.isSender ? "me" : (message.senderName ?? message.senderID ?? "unknown");
  return {
    id: `beeper:${message.chatID}:${message.id}`,
    kind: "work",
    source: "beeper",
    type: "message",
    time: message.timestamp,
    ref: { account: message.accountID, chat: message.chatID, message: message.id },
    content: `${chat?.network ?? "unknown"} · ${chat?.title ?? "unknown"} · ${sender}: ${
      text.length > excerptLimit ? `${text.slice(0, excerptLimit)}…` : text
    }`,
  };
}

export function connectedEvent(now: Date): QueuedEvent {
  return {
    id: `beeper:state:connected:${now.toISOString()}`,
    kind: "work",
    source: "beeper",
    type: "bridge.state",
    time: now.toISOString(),
    content:
      "Beeper bridge connected. Messages sent since the previous beeper event may be missing.",
  };
}

export function failedEvent(
  lastConnected: string | undefined,
  reason: string,
  now: Date,
): QueuedEvent {
  return {
    id: `beeper:state:failed:${lastConnected ?? "never"}`,
    kind: "work",
    source: "beeper",
    type: "bridge.state",
    time: now.toISOString(),
    content: `Beeper bridge failed: ${reason}. It restarts automatically; messages are not collected until a connected event follows.`,
  };
}
