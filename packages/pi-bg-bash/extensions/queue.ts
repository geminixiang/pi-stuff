import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Box, Text, truncateToWidth } from "@earendil-works/pi-tui";
import { publish } from "../../pi-eventloop/extensions/mgrd.ts";
import { cleanText, formatDuration } from "./lib.ts";

const key = "notification-queue";
const levels = ["urgent", "steer", "digest"] as const;
export type Level = (typeof levels)[number];

type Notice = {
  customType: string;
  content: string;
  summary: string;
  details: Record<string, unknown>;
  reference?: string;
  eventId?: string;
  type?: string;
  subject?: string;
  level: Level;
  canSteer?: () => boolean;
  wakeIfIdle?: boolean;
};
type Item = Notice & { at: number };

export function createQueue(pi: ExtensionAPI, batchMs: number) {
  let ctx: ExtensionContext | undefined;
  let closed = false;
  let owner: string | undefined;
  let items: Item[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let clock: ReturnType<typeof setInterval> | undefined;

  const ordered = () => levels.flatMap((level) => items.filter((item) => item.level === level));
  const line = (item: Item) =>
    `${item.level} · ${item.summary} · ${formatDuration(Date.now() - item.at)} waiting`;

  function update() {
    if (!items.length && clock) {
      clearInterval(clock);
      clock = undefined;
    }
    if (!ctx?.hasUI) return;
    const { ui } = ctx;
    ui.setStatus(
      key,
      ["urgent", "digest", "steer"]
        .map((level) => `${level} ${items.filter((item) => item.level === level).length}`)
        .join(" · "),
    );
    const preview = ordered().slice(0, 5);
    ui.setWidget(
      key,
      preview.length
        ? (_tui, theme) => ({
            render: (width) =>
              preview.map((item) =>
                theme.fg(
                  item.level === "urgent" ? "warning" : item.level === "digest" ? "dim" : "accent",
                  truncateToWidth(line(item), width),
                ),
              ),
            invalidate() {},
          })
        : undefined,
      { placement: "belowEditor" },
    );
    if (items.length && !clock) {
      clock = setInterval(update, 1000);
      clock.unref();
    }
  }

  function send(level: Level) {
    if (level === "steer") {
      for (const item of items) {
        if (item.level === "steer" && !item.canSteer?.()) {
          item.level = item.wakeIfIdle ? "urgent" : "digest";
        }
      }
    }
    const batch = items.filter((item) => item.level === level);
    if (!batch.length) return;
    items = items.filter((item) => item.level !== level);
    const first = batch[0];
    const message =
      batch.length === 1
        ? {
            customType: first.customType,
            content: first.content,
            details: first.details,
            display: true,
          }
        : {
            customType: key,
            content: `${level} notifications (${batch.length})\n${batch.map((item) => `- ${item.summary}${item.reference ? ` · ${item.reference}` : ""}`).join("\n")}`,
            details: {
              items: batch.map(({ customType, content, details }) => ({
                customType,
                content,
                details,
              })),
            },
            display: true,
          };
    pi.sendMessage(
      message,
      level === "digest"
        ? { deliverAs: "nextTurn" }
        : { deliverAs: level === "urgent" ? "followUp" : "steer", triggerTurn: true },
    );
  }

  function enqueue(notice: Notice) {
    if (closed) return;
    const manager = owner;
    if (!manager || !notice.eventId || !notice.type || !notice.subject) return add(notice);
    publish({
      id: notice.eventId,
      source: "bg-bash",
      type: notice.type,
      subject: `job/${manager}/${notice.subject}`,
      owner: manager,
      time: new Date().toISOString(),
      data: { summary: notice.summary, content: notice.content },
    }).then(
      (result) => {
        if (result !== "stored") add(notice);
      },
      () => add(notice),
    );
  }

  function add(notice: Notice) {
    if (closed) return;
    const level = notice.level === "steer" && !notice.wakeIfIdle && !notice.canSteer?.()
      ? "digest"
      : notice.level;
    items.push({
      ...notice,
      summary: cleanText(notice.summary).replace(/\s+/g, " ").slice(0, 220),
      level,
      at: Date.now(),
    });
    if (level !== "digest" && !timer) {
      timer = setTimeout(() => {
        timer = undefined;
        send("steer");
        send("urgent");
        update();
      }, batchMs);
      timer.unref();
    }
    update();
  }

  pi.events?.on("pi-stuff:role", (state) => {
    owner =
      state &&
      typeof state === "object" &&
      "role" in state &&
      state.role === "manager" &&
      "name" in state &&
      typeof state.name === "string" &&
      state.name
        ? state.name
        : undefined;
  });
  pi.on("session_start", (_event, context) => {
    closed = false;
    ctx = context;
    update();
  });
  pi.on("before_agent_start", (event) => {
    if ("messageType" in event && event.messageType !== "user") return;
    send("digest");
    update();
  });
  pi.on("session_shutdown", () => {
    closed = true;
    clearTimeout(timer);
    clearInterval(clock);
    if (ctx?.hasUI) {
      ctx.ui.setStatus(key, undefined);
      ctx.ui.setWidget(key, undefined);
    }
    timer = clock = ctx = undefined;
    items = [];
  });
  pi.registerMessageRenderer<{ items?: { content: string }[] }>(
    key,
    (message, { expanded, outputPad }, theme) => {
      const content =
        expanded && message.details?.items
          ? message.details.items.map((item) => item.content).join("\n\n")
          : typeof message.content === "string"
            ? message.content
            : "";
      const box = new Box(outputPad, 1, (s) => theme.bg("customMessageBg", s));
      box.addChild(new Text(content, 0, 0));
      return box;
    },
  );
  pi.registerCommand("queue", {
    description: "Show pending notifications without sending them",
    async handler(_args, context) {
      if (context.hasUI)
        context.ui.notify(
          items.length ? ordered().map(line).join("\n") : "No pending notifications.",
          "info",
        );
    },
  });
  return enqueue;
}
