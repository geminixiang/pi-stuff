# pi-stuff

Monorepo for `@geminixiang` packages that extend the [Pi coding agent](https://github.com/badlogic/pi-mono).

## Install

Install the suite extensions and default skills with one command:

```sh
pi install git:github.com/geminixiang/pi-stuff
```

Run `pi config` to turn individual resources off. Each package with an npm badge in the table below can also be installed on its own, for example `pi install npm:@geminixiang/pi-simplify`. Remove the standalone entry when you switch to the suite, so tools are not registered twice.

Open Pi. On first load it verifies this checkout’s native [mgrd](packages/mgrd), starts your profile’s daemon and makes the terminal command available. No Go, manager role or manual link is required for a pinned release. If your login shell has no safe writable bin directory on PATH, Pi prints the exact command to add one.

After configuring an upstream, run `mgrd service enable github-bridge`, `beeper-bridge` or `mail-bridge` (one host per source).

## Default skills

The suite selects 20 skills. No separate skills checkout, symlinks or sync step is needed.

- **Written here:** `ego-browser` (a launcher for the browser's own guide), `evidence-chain`, `github-writing`, `macos-disk-cleanup`, `manager-workflow` (in [`pi-manager`](packages/pi-manager)), `technology-judgment` and `write-as-me`.
- **By other authors:** see [Credits](#credits).

`pi-agent-team`, `pi-packyapi`, `pi-simplify` and the skills inside standalone packages are not loaded by the suite. Install those packages on their own if you need them.

On an existing machine, update the suite, review any previous filters in `pi config`, and check for duplicate global or project skills before restarting Pi. The package does not change user settings or remove local copies. It does not transfer credentials, model configuration or external programs such as ego-browser. To change the default set, edit `scripts/suite-manifest.ts`, regenerate with `node scripts/suite-manifest.ts --write`, and run `npm run check:suite`.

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
| [`@geminixiang/pi-uv`](packages/pi-uv)                               | 0.1.0 (private)                                                                                                                 | Redirect Python tooling in Pi's bash tool to `uv`.                                                   |
| [`@geminixiang/pi-context`](packages/pi-context)                     | 0.1.0 (private)                                                                                                                 | Inspect what fills the Pi context window and how it changes per request.                             |
| [`@geminixiang/pi-manager`](packages/pi-manager)                     | 0.1.0 (private)                                                                                                                 | Manage Rex workers from a Pi pane.                                                                   |
| [`@geminixiang/pi-eventloop`](packages/pi-eventloop)                 | 0.1.0 (private)                                                                                                                 | Deliver mgrd subscription events to a Pi manager session.                                            |
| [`@geminixiang/mgrd`](packages/mgrd)                                 | 0.1.0 (private)                                                                                                                 | Standalone local CloudEvents ingress and event store for the manager.                                |

The standalone `@geminixiang/pi-code-smell` package is intentionally not part of this repository. Its functionality remains available through `@geminixiang/pi-simplify`.

## Deprecated

[`deprecated/`](deprecated) holds packages that are no longer installed with the suite or released. See its README for the reasons and replacements.

## Credits

Thank you to the authors whose work ships with this suite. Each copied skill keeps its license file and names its author, exact source and changes in its frontmatter.

| Skill or extension                                                                                                                                                                | Author                                                                                                              | License    |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ---------- |
| [`archify`](skills/archify)                                                                                                                                                       | [tt-a1i](https://github.com/tt-a1i/archify), based on work by Cocoon AI                                             | MIT        |
| [`code-review`](skills/code-review), [`codebase-design`](skills/codebase-design), [`diagnosing-bugs`](skills/diagnosing-bugs), [`research`](skills/research), [`tdd`](skills/tdd) | [Matt Pocock](https://github.com/mattpocock/skills)                                                                 | MIT        |
| [`design-principles`](skills/design-principles), [`project-goals`](skills/project-goals), [`empirical-research`](skills/empirical-research)                                       | [Haobing Chu](https://github.com/frankchu91/elemental-agent-skills), inspired by [Lauren Tan](https://x.com/poteto) | MIT        |
| [`gh`](skills/gh)                                                                                                                                                                 | [GitHub CLI](https://github.com/cli/cli)                                                                            | MIT        |
| [`security-audit`](skills/security-audit)                                                                                                                                         | [Cloudflare](https://github.com/cloudflare/security-audit-skill)                                                    | MIT        |
| [`swiftui-pro`](skills/swiftui-pro)                                                                                                                                               | [Paul Hudson](https://github.com/twostraws/SwiftUI-Agent-Skill)                                                     | MIT        |
| [`uv`](skills/uv), [`pi-uv`](packages/pi-uv)                                                                                                                                      | [Armin Ronacher](https://github.com/mitsuhiko/agent-stuff)                                                          | Apache-2.0 |
| Parts of [`github-writing`](skills/github-writing)                                                                                                                                | [Armin Ronacher](https://github.com/mitsuhiko/agent-stuff) and [Sentry](https://github.com/getsentry/skills)        | Apache-2.0 |

These extensions are not copied. They are pinned npm dependencies, so fixes keep coming from their authors:

- [`@narumitw/pi-btw`](https://github.com/narumiruna/pi-extensions) by なるみ
- [`@router-for-me/pi-cliproxyapi-provider`](https://github.com/router-for-me/pi-cliproxyapi-provider) by Router-For.ME
- [`pi-cliproxyapi-websearch`](https://github.com/hkfires/pi-cliproxyapi-websearch) by hkfires

## License

Unless otherwise noted here or in Credits, packages in this repository are licensed under the MIT License. `packages/pi-native-web-search` is derived from Armin Ronacher's `mitsuhiko/agent-stuff` and is licensed under the Apache License 2.0; see its package-level [`LICENSE`](packages/pi-native-web-search/LICENSE) and attribution.

## Development

Requires Node.js 22.19 or newer. Pi dependencies target **1.x** (peer range `>=1.0.0 <2.0.0`); development and verification use **1.0.4**.

```sh
npm install
npm run verify
npm run pack:check
```

`npm run verify` includes mgrd. It requires the Go toolchain selected by [go.mod](packages/mgrd/go/go.mod), a C compiler for the race detector on Linux and macOS, and access to the Go vulnerability database. To work on a single package without Go, run its scripts with npm's workspace flag:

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
