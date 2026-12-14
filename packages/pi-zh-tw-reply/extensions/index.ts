import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const kind = "require-zh-tw-reply";
const reason =
  "【回覆語言檢查】請用繁體中文與台灣用語（如「軟體、資料、程式、檔案、預設、品質」）把剛才對使用者說的內容重講一次。保留程式碼、指令、路徑、錯誤原文與專有名詞；不要重做任何已執行的操作。寫進檔案、程式、commit、PR、issue、留言的內容維持原語言與專案慣例。若使用者明確要求英文翻譯或文案，請保留英文內容，只用繁體中文補一句說明。";
const simplified =
  /[们这说没对时为会还发过来关实项问题据软体简语转请设档预质测试认让应该备进选输写读开闭网页错统经处务复显节记录连线]/u;

function prose(value: string) {
  const lines: string[] = [];
  let fence: string | undefined;
  for (const line of value.split(/\r\n?|\n/)) {
    if (fence) {
      const close = /^ {0,3}(`{3,}|~{3,})[\t ]*$/.exec(line)?.[1];
      if (close && close[0] === fence[0] && close.length >= fence.length) fence = undefined;
      continue;
    }
    const open = /^ {0,3}(`{3,})([^`]*$)|^ {0,3}(~{3,})/.exec(line);
    if (open) {
      fence = open[1] ?? open[3];
      lines.push("");
    } else lines.push(line);
  }
  const text = lines.join("\n");
  const runs = [...text.matchAll(/`+/g)];
  const next = new Map<number, number>();
  const byLength = new Map<number, number>();
  for (let i = runs.length - 1; i >= 0; i--) {
    const length = runs[i][0].length;
    const close = byLength.get(length);
    if (close !== undefined) next.set(runs[i].index, close);
    byLength.set(length, i);
  }
  let start = 0;
  const parts: string[] = [];
  for (let i = 0; i < runs.length; i++) {
    const open = runs[i];
    const close = next.get(open.index);
    if (close === undefined) continue;
    parts.push(text.slice(start, open.index));
    start = runs[close].index + runs[close][0].length;
    i = close;
  }
  parts.push(text.slice(start));
  return parts.join(" ");
}

const englishThreshold = 0.5;
const urls = /(?:https?:\/\/|www\.)[^\s<>`\p{Script=Han}，。；！？]+/giu;

export function needsRewrite(text: string) {
  const clean = prose(text);
  if (simplified.test(clean.replace(urls, " "))) return true;
  const unquoted = clean
    .replace(/^[\t ]*>.*$/gm, " ")
    .replace(/!?\[[^\]\n]*\]\([^\n)]*\)/g, " ")
    .replace(urls, " ")
    .replace(/"(?:[^"\\\n]|\\.)*"|「[^」\n]*」|『[^』\n]*』/g, (quote) =>
      /\p{Script=Han}/u.test(quote) ? " " : quote,
    );
  const han = unquoted.match(/\p{Script=Han}/gu)?.length ?? 0;
  const words = unquoted.match(/\p{Script=Latin}+(?:['’]\p{Script=Latin}+)*/gu)?.length ?? 0;
  const total = words + han;
  return total > 0 && words / total > englishThreshold;
}

export default function (pi: ExtensionAPI) {
  let candidate = "";
  pi.on("agent_start", () => {
    candidate = "";
  });
  pi.on("agent_end", ({ messages }) => {
    candidate = "";
    try {
      const last = messages.at(-1);
      if (
        last?.role !== "assistant" ||
        last.stopReason === "error" ||
        last.stopReason === "aborted" ||
        last.content.some((part) => part.type === "toolCall")
      )
        return;
      candidate = last.content
        .flatMap((part) => (part.type === "text" ? [part.text] : []))
        .join("\n");
    } catch {}
  });
  pi.on("agent_before_settle", (event) => {
    try {
      if (event.outcome !== "completed" || !needsRewrite(candidate)) return;
      const previous = event.context.contextMessages.findLast(
        (message) => message.role === "user" || message.role === "custom",
      );
      if (previous?.role === "custom" && previous.customType === kind) return;
      const entries = [
        ...event.entries,
        { type: "custom_message" as const, customType: kind, content: reason, display: true },
      ];
      return { entries, continue: true };
    } catch {
      return;
    }
  });
  pi.on("agent_settled", () => {
    candidate = "";
  });
}
