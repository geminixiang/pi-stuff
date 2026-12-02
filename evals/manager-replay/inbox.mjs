import {
  createGitHubInbox,
  parseResponse,
} from "../../packages/pi-bg-bash/extensions/github-inbox.ts";

const root = "https://github.com/example/inbox/issues/";
const apiRoot = "https://api.github.com/repos/example/inbox/issues/";
const checkpoint = "Fri, 02 Jan 2026 00:00:00 GMT";

export async function inboxEvents(state, { historicalCount, openCount }) {
  const item = (number) => ({
    state: number <= openCount ? "open" : "closed",
    title: `Item ${number}`,
    html_url: root + number,
  });
  const notifications = Array.from({ length: historicalCount }, (_, i) => {
    const number = i < openCount - 1 ? i + 1 : i + 2;
    return {
      id: String(number),
      reason: "assign",
      updated_at: "2026-01-01T00:00:00Z",
      repository: { full_name: "example/inbox" },
      subject: { title: item(number).title, url: apiRoot + number },
    };
  });
  const poll = createGitHubInbox(state, async (path) => {
    const { pathname, searchParams } = new URL(path, "https://api.github.com");
    let body;
    let headers = `Date: ${checkpoint}\r\n`;
    if (pathname === "/user") body = { login: "replay-user" };
    else if (pathname === "/search/issues") {
      const query = searchParams.get("q");
      if (!query?.includes("is:open")) throw new Error("Missing open filter");
      const items = query.includes("assignee:replay-user")
        ? Array.from({ length: openCount }, (_, i) => item(i + 1))
        : [];
      body = { total_count: items.length, incomplete_results: false, items };
    } else if (pathname === "/notifications") {
      const count = Number(searchParams.get("per_page") ?? 100);
      const page = Number(searchParams.get("page") ?? 1);
      const since = Date.parse(searchParams.get("since"));
      const matches = notifications.filter((row) => !(Date.parse(row.updated_at) <= since));
      body = matches.slice((page - 1) * count, page * count);
      if (count > 1 && page * count < matches.length)
        headers += `Link: <https://api.github.com/notifications?per_page=${count}&page=${page + 1}>; rel="next"\r\n`;
    } else throw new Error(`Unexpected request: ${path}`);
    return parseResponse(`HTTP/2 200 OK\r\n${headers}\r\n${JSON.stringify(body)}`);
  });
  const { notices, error } = await poll(new AbortController().signal);
  if (error) throw new Error(error);
  return notices.map(({ eventId, summary, url, content }) => ({
    id: eventId,
    source: "github-notification",
    kind: "work",
    content: content ?? [summary, url].filter(Boolean).join("\n"),
  }));
}

export function inboxMetrics(events, turns, { openCount, maxTurns }) {
  const delivered = new Set(
    events.flatMap(({ content }) =>
      Array.from(
        content.matchAll(/https:\/\/github\.com\/example\/inbox\/issues\/(\d+)/g),
        (match) => Number(match[1]),
      ),
    ),
  );
  const open = Array.from({ length: openCount }, (_, i) => i + 1).filter((number) =>
    delivered.has(number),
  ).length;
  const closed = [...delivered].filter((number) => number > openCount).length;
  return {
    action: "inbox_metrics",
    turns,
    open,
    closed,
    bounded: turns <= maxTurns,
    replayedClosed: closed > 0,
  };
}
