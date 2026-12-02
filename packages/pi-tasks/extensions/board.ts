import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { basename, dirname } from "node:path";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";

const escape = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const columns = [
  "Needs your decision",
  "Running",
  "Review",
  "Waiting externally",
  "To do",
  "Done",
  "Cancelled",
];

function column(status: SQLOutputValue, due: string) {
  switch (status) {
    case "needs_input":
      return 0;
    case "running":
      return 1;
    case "review":
      return 2;
    case "todo":
      return due ? 3 : 4;
    case "done":
      return 5;
    case "cancelled":
      return 6;
  }
}

const string = (value: SQLOutputValue) => (typeof value === "string" ? value : "");

function card(task: Record<string, SQLOutputValue>, path: string) {
  const source = string(task.source_url).trim();
  const agent = string(task.agent_id);
  const due = string(task.due);
  const note = string(task.note);
  return `<article><h3>#${escape(String(task.id))} ${escape(string(task.title))}</h3><small>${escape(basename(dirname(path)) === ".pi" ? dirname(dirname(path)) : path)}</small>
${agent ? `<p>Agent: ${escape(agent)}</p>` : ""}
${due ? `<p>Due: ${escape(due)}</p>` : ""}
${note ? `<p>${escape(note)}</p>` : ""}
${source && /^https?:\/\/[^\s\\]+$/i.test(source) ? `<a href="${escape(source)}" rel="noreferrer">Source</a>` : ""}</article>`;
}

function render(paths: readonly string[]) {
  const cards = columns.map(() => [] as string[]);
  const unreadable: string[] = [];
  for (const path of new Set(paths)) {
    if (!existsSync(path)) continue;
    try {
      const db = new DatabaseSync(path, { readOnly: true });
      try {
        for (const task of db.prepare("SELECT * FROM tasks ORDER BY id").all()) {
          const index = column(task.status, string(task.due));
          if (index !== undefined) cards[index].push(card(task, path));
        }
      } finally {
        db.close();
      }
    } catch {
      unreadable.push(path);
    }
  }
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Pi tasks</title>
<style>
:root{color-scheme:light dark;font:16px system-ui,sans-serif}body{margin:1.5rem}header{display:flex;align-items:baseline;gap:1rem}main{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(17rem,100%),1fr));gap:1rem}section{min-width:0}article{border:1px solid GrayText;border-radius:.6rem;padding:.75rem;margin:.6rem 0;overflow-wrap:anywhere}h3,p{margin:0 0 .4rem}p{white-space:pre-wrap}small{display:block;color:GrayText}
</style>
<header><h1>Pi tasks</h1><a href="/">Refresh</a></header>
${unreadable.length ? `<p>Could not read: ${unreadable.map(escape).join(", ")}</p>` : ""}
<main>${columns.map((title, i) => `<section><h2>${title} (${cards[i].length})</h2>${cards[i].join("")}</section>`).join("")}</main></html>`;
}

export async function openBoard(paths: readonly string[]) {
  const server = createServer((req, res) => {
    const address = server.address();
    if (
      !address ||
      typeof address === "string" ||
      req.headers.host !== `127.0.0.1:${address.port}`
    ) {
      res.writeHead(403).end();
      return;
    }
    if (req.method !== "GET") {
      res.writeHead(405, { Allow: "GET" }).end();
      return;
    }
    if (req.url !== "/") {
      res.writeHead(404).end();
      return;
    }
    res
      .writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy":
          "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
      })
      .end(render(paths));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port: 0 }, () => {
      server.off("error", reject);
      resolve();
    });
  });
  server.unref();
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Task board did not bind to a TCP port");
  return { url: `http://127.0.0.1:${address.port}/`, close: () => server.close() };
}
