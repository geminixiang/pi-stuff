import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type Model,
} from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import eventloop from "../extensions/index.ts";
import type { Transport } from "../extensions/mgrd.ts";

async function until(predicate: () => boolean) {
  const deadline = Date.now() + 3000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, "condition was not reached");
    await delay(10);
  }
}

for (const reload of [false, true])
  test(
    `the user's async input reaches the provider before an urgent retry can steer${reload ? " after reload" : ""}`,
    { timeout: 10_000 },
    async (t) => {
      const dir = await mkdtemp(join(tmpdir(), "eventloop-input-"));
      t.after(() => rm(dir, { recursive: true, force: true }));
      const model: Model<"eventloop-test"> = {
        id: "fixture",
        name: "Fixture",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 32_000,
        maxTokens: 4096,
        provider: "eventloop-test",
        api: "eventloop-test",
        baseUrl: "http://127.0.0.1",
      };
      const requests: string[] = [];
      const inputEntered = Promise.withResolvers<void>();
      const releaseInput = Promise.withResolvers<void>();
      const releaseCursor = Promise.withResolvers<void>();
      const releaseProvider = Promise.withResolvers<void>();
      let cursorReads = 0;
      const parkedReads = Number(reload);
      const releaseSteeredProvider = Promise.withResolvers<void>();
      const acks: unknown[] = [];
      let cursor = 0;
      let pi: ExtensionAPI;
      const transport: Transport = async (method, path, signal, body) => {
        if (path === "/subscriptions") {
          cursorReads++;
          if (cursorReads > parkedReads) await releaseCursor.promise;
          return { status: 200, body: JSON.stringify([{ name: "test", cursor }]) };
        }
        if (path.endsWith("/instructions")) return { status: 200, body: "{}" };
        if (method === "POST") {
          const ack = JSON.parse(body!);
          acks.push(ack);
          cursor = ack.seq;
          return { status: 204, body: "" };
        }
        if (!cursor)
          return {
            status: 200,
            body: JSON.stringify({
              events: [
                { seq: 1, level: "urgent", event: { id: "urgent-fixture", source: "test" } },
              ],
            }),
          };
        return new Promise((_resolve, reject) => {
          if (signal.aborted) reject(signal.reason);
          else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      };
      const settingsManager = SettingsManager.inMemory();
      settingsManager.setRetryEnabled(false);
      const loader = new DefaultResourceLoader({
        cwd: dir,
        agentDir: dir,
        settingsManager,
        disabledBuiltinExtensions: ["mcp", "project-trust"],
        extensionFactories: [
          (api) => {
            pi = api;
            eventloop(api, transport);
          },
          (api) => {
            api.on("input", async ({ text }) => {
              inputEntered.resolve();
              await releaseInput.promise;
              return { action: "transform", text: `${text} expanded` };
            });
            api.registerProvider(model.provider, {
              api: model.api,
              apiKey: "synthetic-test-key",
              baseUrl: model.baseUrl,
              models: [model],
              streamSimple: (_model, context) => {
                requests.push(
                  JSON.stringify(context.messages.filter(({ role }) => role !== "system")),
                );
                const call = requests.length;
                const stream = createAssistantMessageEventStream();
                void (async () => {
                  if (call === 2) await releaseProvider.promise;
                  if (call === 3) await releaseSteeredProvider.promise;
                  const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
                  const response: AssistantMessage = {
                    role: "assistant",
                    content: [{ type: "text", text: "test reply" }],
                    api: model.api,
                    provider: model.provider,
                    model: model.id,
                    timestamp: Date.now(),
                    usage: { ...zero, totalTokens: 0, cost: { ...zero, total: 0 } },
                    stopReason: call === 1 ? "error" : "stop",
                    ...(call === 1 ? { errorMessage: "synthetic provider failure" } : {}),
                  };
                  if (call === 1) stream.push({ type: "error", reason: "error", error: response });
                  else stream.push({ type: "done", reason: "stop", message: response });
                  stream.end();
                })();
                return stream;
              },
            });
          },
        ],
      });
      await loader.reload();
      const sessionManager = SessionManager.inMemory(dir);
      const { session } = await createAgentSession({
        cwd: dir,
        agentDir: dir,
        settingsManager,
        resourceLoader: loader,
        model,
        sessionManager,
      });
      t.after(() => {
        releaseInput.resolve();
        releaseCursor.resolve();
        releaseProvider.resolve();
        releaseSteeredProvider.resolve();
        pi.events.emit("pi-stuff:role", { role: "worker" });
        session.dispose();
      });
      await session.bindExtensions({ onError: () => {} });
      pi!.events.emit("pi-stuff:role", { role: "manager", name: "test" });
      await until(() => requests.length === 1 && session.isIdle);
      assert.deepEqual(acks, []);
      if (reload) {
        await session.reload();
        pi!.events.emit("pi-stuff:role", { role: "manager", name: "test" });
        await until(() => cursorReads === parkedReads);
        assert.equal(requests.length, 1);
        assert.deepEqual(acks, []);
      }

      const prompt = session.prompt("original prompt");
      void prompt.catch(() => {});
      await inputEntered.promise;
      await delay(150);
      assert.equal(requests.length, 1);
      assert.equal(cursorReads, parkedReads);
      assert.deepEqual(acks, []);
      releaseInput.resolve();
      await until(() => requests.length === 2 && cursorReads === parkedReads + 1);
      assert.match(requests[1], /original prompt expanded/);
      releaseCursor.resolve();
      await until(
        () =>
          requests.length === 2 &&
          session.agent
            .peekQueuedMessages()
            .some(
              (message) => message.role === "custom" && message.customType === "manager-urgent",
            ),
      );
      assert.equal(session.agent.peekQueuedMessages().length, 1);
      assert.deepEqual(acks, []);
      releaseProvider.resolve();
      await until(() => requests.length === 3);
      assert.deepEqual(acks, []);
      releaseSteeredProvider.resolve();
      await prompt;
      await until(() => acks.length === 1);
      assert.equal(requests.length, 3);
      assert.deepEqual(acks, [{ seq: 1, turn: { mode: "steer", events: 1 } }]);
      assert.equal(
        sessionManager
          .getBranch()
          .filter(
            (entry) =>
              entry.type === "custom_message" &&
              entry.customType === "manager-urgent" &&
              JSON.stringify(entry.details) ===
                JSON.stringify({ subscription: "test", sequences: [1] }),
          ).length,
        2,
      );
    },
  );
