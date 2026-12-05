import { isManagerName, Rex } from "./rex.ts";

export const panePrefix = "pi-manager:pane:";

export type Pane = { name: string; session: string; blockId: string };

export async function panes(rex: Rex): Promise<Pane[]> {
  const found: Pane[] = [];
  for (const session of await rex.sessions()) {
    const view = await new Rex(session).snapshot();
    for (const window of view.windows) {
      for (const block of window.layers.flatMap((layer) => layer.blocks)) {
        const name = block.label.slice(panePrefix.length);
        if (block.label.startsWith(panePrefix) && isManagerName(name))
          found.push({ name, session, blockId: block.block_id });
      }
    }
  }
  return found;
}

export type Listed = { name: string; backlog?: number; panes: Pane[] };

export function listing(
  subscriptions: { name: string; backlog: number }[],
  found: Pane[],
): Listed[] {
  const names = [
    ...new Set([...subscriptions.map(({ name }) => name), ...found.map(({ name }) => name)]),
  ];
  return names.sort().map((name) => ({
    name,
    backlog: subscriptions.find((entry) => entry.name === name)?.backlog,
    panes: found.filter((pane) => pane.name === name),
  }));
}
