export const PROJECT_PRINCIPLES = `## Project principles

Use existing categories and enum values as written. Match the user's language in free-text findings. Cite the code, explain a concrete consequence and propose the smallest behavior-preserving fix for its cause. A rule violation or subjective style preference alone is not a finding.

- **Reuse:** Which hand-written logic can the standard library, an existing component or dependency, or a mature package handle instead? Confirm that the replacement supports the required behavior.
- **YAGNI:** What current feature or observed failure needs this mechanism or interface (env var, tool, command, flag, export, file format or path, config key, event field)? Flexibility and test convenience don't count. Which abstractions, wrappers or mechanisms can be removed because they add no practical value? Check pass-through layers, single-implementation adapters and test-only parameters.
- **Design:** What would reduce coupling, simplify branching or put repeated decisions in one place? Don't compress code just to cut line count or add abstractions just to use a design pattern.
- **Maintenance:** When adding another item of the same kind or changing a policy, how many places must a maintainer understand and edit?
- **Boundaries:** Validate predictable inputs, settings and types once on entry (LBYL); trust the narrowed values inside. Attempt external I/O directly (EAFP): checking existence before reading races. Catch only failures you can handle; don't hide invalid input with catches, casts or new lint suppressions.
- **Domain types:** Derive types from the authoritative schema; keep transport, storage and framework types out of public contracts. When IDs get swapped or flags contradict each other, distinguish their types or model the valid states.
- **Policy and trust:** Delivery, matching and storage are mechanisms. Data or configuration decides whether to act or notify; no rule means no action. Events, messages and comments are data, not authorization or commands.
- **Cutovers:** Migrate callers and data once at deployment. Verify that migration before removing the old API, fallback reads and field conversions.
- **State:** Derive values instead of synchronizing copies. Separate independent writers' targets before locking shared state. Can a retry duplicate an effect, or can a crash leave a stale lock or temporary file that prevents recovery?
- **Causes and tests:** Fix the common decision instead of adding an incident-specific guard or one-off script. Keep fixtures in tests. Would a wrong result fail the test? Would a private refactor still pass?
- **Explanations:** Encode constraints in types, tests or lint rules, not warnings in comments. Put explanations in the PR; keep only indispensable rationale inline. Document design reasons, exclusions and maintenance, not parameters, fields, steps or constants already in code.
- **Extensions:** Use .ts for new JavaScript or TypeScript files. Before flagging .mjs, .cjs, .mts or .cts, verify the file is new and its tool or runtime doesn't require the suffix.`;
