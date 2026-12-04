# Manager replay

Replay drives the real Pi event loop with synthetic events and virtual time. Each scenario isolates one judgment from the real-world action: the model can make a decision, but the fixture only writes that decision into a local event log. Assertions match explicit records, so a fluent explanation cannot substitute for the required action. A fresh session for every scenario prevents one scenario from leaking into another. The suite supplies the available actions separately from the assertions. The fixture sees the action vocabulary but not the expected outcomes, so another suite can reuse the harness without changing its code.

Use a configured CLIProxyAPI provider. The runner loads only that provider and the test extensions. A separate replay subscription backed by an in-memory store exercises delivery without contacting the running mgrd or consuming its events. The virtual clock advances between event groups after the previous group settles; model latency is not simulated. This measures the decisions and end-to-end delivery in these scenarios, not latency or the behavior of external systems.

`node evals/manager-replay/run.mjs --model cliproxyapi/gpt-6.2-sol:low --model cliproxyapi/gpt-6-luna:low --runs 3`
