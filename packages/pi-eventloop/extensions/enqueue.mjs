#!/usr/bin/env node
import { enqueue } from "./queue.mjs";

const [kind, id, ...words] = process.argv.slice(2);
if (!id || !words.length || !["work", "card"].includes(kind)) {
  console.error("Usage: pi-eventloop <work|card> <id> <content>");
  process.exitCode = 1;
} else {
  enqueue({ id, kind, source: "cli", content: words.join(" ") });
}
