import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { resolveWorkerModel, ModelRequests, watchWorkerModel } from "../extensions/model.ts";

const block = "block:00000000-0000-4000-8000-000000000001";
const models = ["~openai/gpt-sol-latest", "google/gemma:free", "openai/gpt:batch"];
type Registry = Parameters<typeof resolveWorkerModel>[1];
const registry = (authenticated = true): Registry => ({
  find(provider, id) {
    if (provider === "openrouter" && models.includes(id))
      return { provider, id } as NonNullable<ReturnType<Registry["find"]>>;
  },
  getApiKeyAndHeaders: async () => (authenticated ? { ok: true } : { ok: false, error: "test" }),
});

test("exact lookup preserves aliases and variant suffixes and rejects unauthenticated choices", async () => {
  for (const id of models) {
    assert.equal((await resolveWorkerModel(`openrouter/${id}`, registry())).model.id, id);
    const choice = await resolveWorkerModel(`openrouter/${id}:medium`, registry());
    assert.equal(choice.model.id, id);
    assert.equal(choice.thinking, "medium");
  }
  await assert.rejects(resolveWorkerModel("openrouter/mistyped", registry()), /Unknown/);
  await assert.rejects(
    resolveWorkerModel("openrouter/google/gemma:free", registry(false)),
    /authentication/,
  );
});

test("a mail-only request is unapplied until its own matching acknowledgement", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-model-request-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const box = new ModelRequests(root, block);
  const first = box.submit("alpha", 1, "openrouter/google/gemma:free");
  assert.deepEqual(box.request(), first);
  assert.equal(box.result(), undefined);
  box.acknowledge(first, { model: first.model });
  assert.deepEqual(box.result(), { id: first.id, model: first.model });
  const second = box.submit("alpha", 1, "openrouter/openai/gpt:batch");
  assert.notEqual(second.id, first.id);
  assert.equal(box.result(), undefined);
});

test("the worker defers its mailbox until idle, then rejects a transferred owner's request", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-model-idle-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const box = new ModelRequests(root, block);
  const model = "openrouter/openai/gpt:batch";
  let idle = false;
  let owner = "alpha";
  let current: ReturnType<Registry["find"]>;
  let count = 0;
  const worker = watchWorkerModel(
    box,
    {
      setModel: async (choice) => {
        count++;
        current = choice;
        return true;
      },
      setThinkingLevel: () => {},
    },
    {
      get model() {
        return current;
      },
      thinkingLevel: "off",
      ui: { notify() {} },
      modelRegistry: registry(),
      isIdle: () => idle,
      hasPendingMessages: () => false,
    },
    async (name) => name === owner,
  );
  t.after(worker.close);
  box.submit("alpha", 1, model);
  await worker.drain();
  assert.equal(count, 0);
  assert.equal(box.result(), undefined);
  idle = true;
  await worker.drain();
  assert.equal(count, 1);
  assert.equal(box.result()?.model, `${model}:off`);
  box.submit("alpha", 1, "openrouter/google/gemma:free");
  owner = "beta";
  await worker.drain();
  assert.equal(count, 1);
  assert.equal(box.result()?.error, "Worker ownership changed");
});
