import assert from "node:assert/strict";
import { test } from "node:test";
import { workerModelCommand } from "../extensions/model.ts";

for (const result of ["missing", "unauthenticated", "applied"] as const) {
  test(`worker model command: ${result}`, async () => {
    const candidate = { provider: "test", id: "namespace/model" } as NonNullable<
      ReturnType<Parameters<typeof workerModelCommand>[1]["modelRegistry"]["find"]>
    >;
    const calls: unknown[] = [];
    const ui = { notify: (text: string, level?: string) => calls.push([text, level]) };
    await workerModelCommand(
      "test/namespace/model:medium aaaaaaaa",
      {
        isIdle: () => true,
        hasPendingMessages: () => false,
        ui,
        modelRegistry: {
          find: (provider, id) => {
            assert.deepEqual([provider, id], ["test", "namespace/model"]);
            return result === "missing" ? undefined : candidate;
          },
        },
      },
      {
        setModel: async (model) => {
          calls.push(model);
          return result === "applied";
        },
        setThinkingLevel: (level) => calls.push(level),
      },
    );
    if (result === "applied") assert.deepEqual(calls.slice(0, 2), [candidate, "medium"]);
    else assert.equal(calls.includes("medium"), false);
    assert.equal((calls.at(-1) as string[])[1], result === "applied" ? "info" : "error");
  });
}
