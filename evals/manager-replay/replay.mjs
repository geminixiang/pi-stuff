export const replayName = "replay";

export class Clock {
  now = 0;

  advance(at) {
    if (at < this.now) throw new Error("Replay events must be sorted by time");
    this.now = at;
  }
}

export function* ticks(events) {
  const clock = new Clock();
  for (let i = 0; i < events.length;) {
    clock.advance(events[i].at);
    const group = [];
    while (events[i]?.at === clock.now) group.push(events[i++]);
    yield { at: clock.now, events: group };
  }
}

export function check(scenario, log) {
  const matches = (expected) =>
    log.some((row) => Object.entries(expected).every(([key, value]) => row[key] === value));
  return {
    missing: scenario.must.filter((rule) => !matches(rule)),
    forbidden: scenario.must_not.filter(matches),
  };
}
