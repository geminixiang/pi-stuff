#!/usr/bin/env bash
exec node --input-type=module - "$@" <<'JS'
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';

const dryRun = process.argv.slice(2).includes('--dry-run');
const state = process.env.GH_NOTIF_STATE || join(homedir(), '.pi', 'gh-notif-seen.txt');
const bot = new RegExp(process.env.GH_NOTIF_BOT_PATTERN || '\\[bot\\]$', 'i');
const agent = new RegExp(process.env.GH_NOTIF_AGENT_MARKER_PATTERN || 'agent[- ]drafted|generated with |follow[- ]?up reminder', 'i');
const apiHost = 'https://api.github.com';
const endpoint = '/notifications?all=false&participating=true';
const fallbackInterval = 60;
let login;
let modified;

function get(path, lastModified) {
  const flags = lastModified ? ['-H', `If-Modified-Since: ${lastModified}`] : [];
  const result = spawnSync('gh', ['api', '--hostname', 'github.com', '-i', ...flags, path], {
    encoding: 'utf8', timeout: 25_000, maxBuffer: 8 * 1024 * 1024,
  });
  const [rawHead, ...rest] = (result.stdout || '').replace(/\r\n/g, '\n').split('\n\n');
  const [statusLine, ...headerLines] = rawHead.split('\n');
  const status = Number(/^HTTP\/\S+\s+(\d+)/.exec(statusLine)?.[1]);
  const headers = new Map();
  for (const line of headerLines) {
    const colon = line.indexOf(':');
    if (colon > 0) headers.set(line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim());
  }
  if (status === 304) return { status, headers };
  if (result.status !== 0 || !Number.isInteger(status) || status < 200 || status >= 300) {
    const err = new Error(Number.isInteger(status) ? `GitHub request failed (status ${status})` : 'GitHub request failed (network, timeout or authentication)');
    err.headers = headers;
    throw err;
  }
  return { status, headers, body: JSON.parse(rest.join('\n\n')) };
}

function apiPath(url) {
  if (typeof url !== 'string') return;
  try {
    const value = new URL(url);
    if (value.origin === apiHost) return value.pathname + value.search;
  } catch {}
}

function mentionLevel(item) {
  const path = apiPath(item.subject?.latest_comment_url);
  if (!path) return 'digest';
  const { body: comment } = get(path);
  const author = comment?.user?.login;
  const body = comment?.body;
  if (typeof author !== 'string' || typeof body !== 'string' || comment.user.type === 'Bot' || bot.test(author) || agent.test(body)) return 'digest';
  login ??= get('/user').body?.login;
  if (typeof login !== 'string' || !/^[a-z\d-]+$/i.test(login) || login.toLowerCase() === author.toLowerCase()) return 'digest';
  const unquoted = body.replace(/```[\s\S]*?```|`[^`\n]*`|^>.*$/gm, '');
  return new RegExp(`(^|[^a-z\\d_@-])@${login}(?![a-z\\d_-])`, 'i').test(unquoted) ? 'urgent' : 'digest';
}

function pollInterval(headers) {
  const value = Number(headers?.get('x-poll-interval'));
  return Number.isSafeInteger(value) && value > 0 && value <= 2_147_483 ? value : fallbackInterval;
}

function seenKeys() {
  try { return new Set(readFileSync(state, 'utf8').split(/\r?\n/)); }
  catch (error) { if (error.code === 'ENOENT') return new Set(); throw error; }
}

const oneLine = (text) => String(text ?? '').replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ').trim();

function poll() {
  let interval = fallbackInterval;
  try {
    const probe = get(`${endpoint}&per_page=1`, modified);
    interval = pollInterval(probe.headers);
    const timestamp = probe.headers.get('last-modified');
    if (probe.status === 304 || (timestamp && timestamp === modified)) return { interval, count: 0, status: probe.status };
    const seen = seenKeys();
    const latestSeen = [...seen].reduce((latest, key) => {
      const time = Date.parse(key.slice(key.indexOf('|') + 1));
      return Number.isFinite(time) ? Math.max(latest, time) : latest;
    }, 0);
    const checkpoint = modified ? Date.parse(modified) : latestSeen;
    const since = checkpoint ? `&since=${encodeURIComponent(new Date(checkpoint - 1000).toISOString())}` : '';
    let next = `${endpoint}&per_page=100${since}`;
    const keys = [];
    const lines = [];
    let detailError;
    while (next) {
      const { headers, body } = get(next);
      if (!Array.isArray(body)) throw new Error('unexpected notifications response');
      for (const item of body) {
        if (!item?.id || !item.updated_at) continue;
        const key = `${item.id}|${item.updated_at}`;
        if (seen.has(key)) continue;
        seen.add(key);
        keys.push(key);
        if (item.reason === 'author' || item.reason === 'subscribed') continue;
        let level = item.reason === 'review_requested' || item.reason === 'assign' ? 'urgent' : 'digest';
        if (item.reason === 'mention') {
          try { level = mentionLevel(item); }
          catch (error) { detailError ??= error.message; }
        }
        const number = apiPath(item.subject?.url)?.match(/\/(?:pulls|issues)\/(\d+)$/)?.[1];
        const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
        lines.push(`GH-NOTIF ${level} ${stamp}Z [${oneLine(item.reason)}] ${oneLine(item.repository?.full_name)} ${oneLine(item.subject?.type)}${number ? ` #${number}` : ''} ${oneLine(item.subject?.title)}`);
      }
      const link = /<([^>]+)>\s*;\s*rel="next"/i.exec(headers.get('link') || '')?.[1];
      next = apiPath(link);
    }
    if (keys.length && !dryRun) {
      mkdirSync(dirname(state), { recursive: true });
      appendFileSync(state, `${keys.join('\n')}\n`, { mode: 0o600 });
    }
    if (timestamp && Number.isFinite(Date.parse(timestamp))) modified = timestamp;
    if (detailError) console.log(`GH-NOTIF-ERROR comment detail unavailable; kept as digest (${oneLine(detailError)})`);
    for (const line of lines) console.log(line);
    return { interval, count: lines.length, status: probe.status };
  } catch (error) {
    if (error.headers?.has('x-poll-interval')) interval = pollInterval(error.headers);
    console.log(`GH-NOTIF-ERROR ${oneLine(error.message)}`);
    return { interval, count: 0, status: 'error' };
  }
}

do {
  const { interval, count, status } = poll();
  if (dryRun) {
    console.log(`GH-NOTIF-DRY-RUN status=${status} interval=${interval}s notices=${count} (seen file unchanged)`);
    process.exitCode = status === 'error' ? 1 : 0;
    break;
  }
  await sleep(interval * 1000);
} while (true);
JS
