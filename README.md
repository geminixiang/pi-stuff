# pi-stuff

Monorepo for `@geminixiang` packages that extend the [Pi coding agent](https://github.com/badlogic/pi-mono).

## Install

Install the whole suite (every extension and skill below) with one command:

```sh
pi install git:github.com/geminixiang/pi-stuff
```

Run `pi config` to turn individual resources off. Each package with an npm badge in the table below can also be installed on its own, for example `pi install npm:@geminixiang/pi-simplify`. Remove the standalone entry when you switch to the suite, so tools are not registered twice.

`pi install` loads only the Pi extensions and skills. `mgrd`, `beeper-bridge` and `github-bridge` are long-running processes outside Pi: set them up with launchd as described in their own READMEs, and run them on only one machine per user.

Shared skills in [`skills/`](skills): `evidence-chain`, `manager-workflow`, `pr`, `rigor-mode`, `taiwan-patent`, `ui-evidence`, `upstream-pr`.

## Packages

| Package                                                              | Version                                                                                                                         | Description                                                                                          |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| [`@geminixiang/pi-simplify`](packages/pi-simplify)                   | [![npm](https://img.shields.io/npm/v/%40geminixiang%2Fpi-simplify)](https://www.npmjs.com/package/@geminixiang/pi-simplify)     | Review changed code for reuse, quality, and efficiency. It also includes the `/code-smell` workflow. |
| [`@geminixiang/pi-agent-team`](packages/pi-agent-team)               | [![npm](https://img.shields.io/npm/v/%40geminixiang%2Fpi-agent-team)](https://www.npmjs.com/package/@geminixiang/pi-agent-team) | Rule-agnostic independent agent sessions with private mailboxes, handoff, claims, and causal audit.  |
| [`@geminixiang/pi-native-web-search`](packages/pi-native-web-search) | 0.2.0 (not on npm)                                                                                                              | Search the web through Pi's configured OpenAI Codex or Anthropic account.                            |
| [`@geminixiang/pi-packyapi`](packages/pi-packyapi)                   | [![npm](https://img.shields.io/npm/v/%40geminixiang%2Fpi-packyapi)](https://www.npmjs.com/package/@geminixiang/pi-packyapi)     | Use a curated PackyAPI model catalog with secure Pi login.                                           |
| [`@geminixiang/pi-diff`](packages/pi-diff)                           | [![npm](https://img.shields.io/npm/v/%40geminixiang%2Fpi-diff)](https://www.npmjs.com/package/@geminixiang/pi-diff)             | Open a GitHub-like Git diff viewer in the browser.                                                   |
| [`@geminixiang/pi-gpt-image`](packages/pi-gpt-image)                 | [![npm](https://img.shields.io/npm/v/%40geminixiang%2Fpi-gpt-image)](https://www.npmjs.com/package/@geminixiang/pi-gpt-image)   | Generate and edit images through the active GPT provider's hosted image tool.                        |
| [`@geminixiang/pi-bg-bash`](packages/pi-bg-bash)                     | 0.1.0 (not on npm)                                                                                                              | Run long shell commands in the background and get notified when they exit.                           |
| [`@geminixiang/pi-loop`](packages/pi-loop)                           | 0.1.0 (not on npm)                                                                                                              | Session-scoped recurring prompts, modeled on Claude Code's `/loop`.                                  |
| [`@geminixiang/pi-tasks`](packages/pi-tasks)                         | 0.1.0 (private)                                                                                                                 | Project-level SQLite task list for a Pi session that delegates work to subagents.                    |
| [`@geminixiang/pi-manager`](packages/pi-manager)                     | 0.1.0 (private)                                                                                                                 | Manage Rex workers from a Pi pane.                                                                   |
| [`@geminixiang/pi-eventloop`](packages/pi-eventloop)                 | 0.1.0 (private)                                                                                                                 | Durable background event loop for the Rex manager session.                                           |
| [`@geminixiang/pi-state`](packages/pi-state)                         | 0.0.0 (private)                                                                                                                 | Internal state-directory migration shared by `pi-bg-bash` and `pi-tasks`.                            |
| [`@geminixiang/mgrd`](packages/mgrd)                                 | 0.1.0 (private)                                                                                                                 | Standalone local CloudEvents ingress and event store for the manager.                                |
| [`@geminixiang/beeper-bridge`](packages/beeper-bridge)               | 0.1.0 (private)                                                                                                                 | Standalone process that bridges Beeper Desktop messages into `mgrd`.                                 |
| [`@geminixiang/github-bridge`](packages/github-bridge)               | 0.1.0 (private)                                                                                                                 | Standalone process that bridges GitHub notifications into `mgrd`.                                    |

The standalone `@geminixiang/pi-code-smell` package is intentionally not part of this repository. Its functionality remains available through `@geminixiang/pi-simplify`.

## Deprecated

[`deprecated/`](deprecated) holds packages that are no longer installed with the suite or released. See its README for the reasons and replacements.

## License

Unless otherwise noted, packages in this repository are licensed under the MIT License. `packages/pi-native-web-search` is derived from Armin Ronacher's `mitsuhiko/agent-stuff` and is licensed under the Apache License 2.0; see its package-level [`LICENSE`](packages/pi-native-web-search/LICENSE) and attribution.

## Development

Requires Node.js 22.19 or newer. Pi dependencies target **1.x** (peer range `>=1.0.0 <2.0.0`); development and verification use **1.0.4**.

```sh
npm install
npm run verify
npm run pack:check
```

Run a command for one package with npm's workspace flag:

```sh
npm test --workspace @geminixiang/pi-diff
npm run lint --workspace @geminixiang/pi-simplify
```

## Release skill

The repository includes a project-local [`release` skill](.pi/skills/release/SKILL.md). It prepares and publishes one workspace at a time using package-scoped release tags such as `pi-diff@0.4.1`, then verifies the trusted-publishing workflow and npm registry result.

## Publishing

Each workspace is versioned and published independently. Create a GitHub release whose tag has the form `<package>@<version>`, for example:

```text
pi-diff@0.4.1
```

The publish workflow verifies that the tag matches the selected workspace's `package.json` before publishing it to npm with provenance.
