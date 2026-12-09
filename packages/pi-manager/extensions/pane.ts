import { isManagerName, Rex } from "./rex.ts";

export const panePrefix = "manager: ";

export function paneName(label: string) {
  const name = label.slice(panePrefix.length);
  return label.startsWith(panePrefix) && isManagerName(name) ? name : undefined;
}

export type Pane = { name: string; session: string; blockId: string };

export async function panes(rex: Rex): Promise<Pane[]> {
  const found: Pane[] = [];
  for (const session of await rex.sessions()) {
    const view = await new Rex(session).snapshot();
    for (const window of view.windows) {
      for (const block of window.layers.flatMap((layer) => layer.blocks)) {
        const name = paneName(block.label);
        if (name) found.push({ name, session, blockId: block.block_id });
      }
    }
  }
  return found;
}

export type Subscribed = { name: string; backlog: number; instructions: boolean };
export type Listed = { name: string; backlog?: number; instructions?: boolean; panes: Pane[] };

export function listing(subscriptions: Subscribed[], found: Pane[]): Listed[] {
  const names = [
    ...new Set([...subscriptions.map(({ name }) => name), ...found.map(({ name }) => name)]),
  ];
  return names.sort().map((name) => {
    const subscribed = subscriptions.find((entry) => entry.name === name);
    return {
      name,
      backlog: subscribed?.backlog,
      instructions: subscribed?.instructions,
      panes: found.filter((pane) => pane.name === name),
    };
  });
}
