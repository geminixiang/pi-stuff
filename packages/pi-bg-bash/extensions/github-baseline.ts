type SearchPage = { total_count?: number; incomplete_results?: boolean; items?: unknown[] };
type OpenItem = { url: string; title: string; reasons: string[] };
const pageSize = 100;
const searchLimit = 1000;

export async function reconcileGitHub(
  login: string,
  startedAt: number,
  get: (path: string) => Promise<unknown>,
) {
  if (!/^[a-z\d-]+$/i.test(login)) throw new Error("Unexpected GitHub login");
  const items = new Map<string, OpenItem>();
  async function search(qualifier: string, reason: string, range?: [number, number]) {
    const iso = (seconds: number) => new Date(seconds * 1000).toISOString().replace(".000", "");
    const dates = range ? ` created:${iso(range[0])}..${iso(range[1])}` : "";
    const query = encodeURIComponent(`is:open ${qualifier}:${login}${dates}`);
    for (let page = 1; page <= searchLimit / pageSize; page++) {
      const body = (await get(
        `/search/issues?q=${query}&sort=created&order=asc&per_page=${pageSize}&page=${page}`,
      )) as SearchPage;
      const count = body?.total_count;
      if (
        typeof count !== "number" ||
        !Number.isSafeInteger(count) ||
        count < 0 ||
        !Array.isArray(body.items)
      )
        throw new Error("Unexpected GitHub search response");
      if (body.incomplete_results)
        throw new Error("GitHub returned an incomplete reconciliation search");
      if (count > searchLimit) {
        const [from, to] = range ?? [0, Math.floor(startedAt / 1000)];
        if (from >= to) throw new Error("GitHub reconciliation search exceeds its result limit");
        const mid = Math.floor((from + to) / 2);
        await search(qualifier, reason, [from, mid]);
        await search(qualifier, reason, [mid + 1, to]);
        return;
      }
      for (const value of body.items) {
        const item = value as { html_url?: string; title?: string; state?: string } | null;
        if (
          item?.state !== "open" ||
          typeof item.title !== "string" ||
          typeof item.html_url !== "string" ||
          !/^https:\/\/github\.com\/[^/]+\/[^/]+\/(issues|pull)\/\d+$/.test(item.html_url)
        )
          continue;
        const existing = items.get(item.html_url);
        if (!existing)
          items.set(item.html_url, { url: item.html_url, title: item.title, reasons: [reason] });
        else if (!existing.reasons.includes(reason)) existing.reasons.push(reason);
      }
      if (page * pageSize >= count || body.items.length < pageSize) return;
    }
  }
  for (const [qualifier, reason] of [
    ["assignee", "assigned"],
    ["review-requested", "review requested"],
    ["mentions", "mentioned"],
  ]) {
    await search(qualifier, reason);
  }
  return [...items.values()].sort((a, b) => a.url.localeCompare(b.url));
}
