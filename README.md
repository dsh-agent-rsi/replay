<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/banner-dark.svg">
  <img alt="DSH Replay — Git checkpoints, deterministic forks & controlled A/B variants" src="./assets/banner-light.svg">
</picture>

<div align="center">
  <p>
    <strong>English</strong> |
    <a href="README.zh-CN.md">简体中文</a> |
    <a href="PROTOCOL.md">JSON Protocol (v1)</a> |
    <a href="CHANGELOG.md">Changelog</a>
  </p>
  <p>
    <a href="https://www.npmjs.com/package/@dsh-agent-rsi/replay"><img src="https://img.shields.io/npm/v/%40dsh-agent-rsi%2Freplay?style=flat&logo=npm&color=cb3837" alt="npm version"></a>
    <a href="https://github.com/dsh-agent-rsi/replay/actions/workflows/ci.yml"><img src="https://github.com/dsh-agent-rsi/replay/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
    <a href="https://github.com/dsh-agent-rsi/replay"><img src="https://img.shields.io/github/stars/dsh-agent-rsi/replay?style=flat&logo=github" alt="GitHub stars"></a>
    <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/node-%3E%3D22-339933?logo=node.js&logoColor=white" alt="Node.js 22+"></a>
    <a href="https://github.com/deepseek-ai/deepseek-harness"><img src="https://img.shields.io/badge/DSH-0.3.x-4D6BFE" alt="DeepSeek Harness 0.3.x"></a>
    <a href="./LICENSE"><img src="https://img.shields.io/github/license/dsh-agent-rsi/replay" alt="MIT License"></a>
  </p>
</div>

# DSH Replay

The **controlled experimentation and counterfactual branching tool** of [DSH Agent RSI](https://github.com/dsh-agent-rsi) — an AI-first, agent-native experimental infrastructure for recursive self-improvement ([Design Philosophy](https://dsh-agent-rsi.github.io/introduction/design-philosophy.html)).

Inspect a DeepSeek Harness session by turn or event, record Git checkpoints, and fork bounded branches in a new working directory to study how local interventions affect final outcomes. The original session, source files, and staging area stay in place.

**Example.** A task reads a file, then answers. Replaying the whole turn lets the model read the file again. Branching just after the first step lets it answer using the recorded tool result. Use the second option to test what happens after a particular observation.

> `replay` and `inspect` read history offline. `record` and `run` can spend model credits and invoke real tools. A separate working directory does not isolate credentials, network access, absolute paths or external services.

## Install

Works on Linux, macOS and Windows with DeepSeek Harness (`dsh` 0.3.0-rc.5), Git and Node.js 22+ — no PowerShell required.

### Recommended: standalone CLI

Install once to put `dsh-replay` (and `dsh-rsi-replay`) directly on `PATH`:

```bash
npm install -g @dsh-agent-rsi/replay
dsh-replay --help
```

Or install directly from GitHub / a local checkout:

```bash
npm install -g github:dsh-agent-rsi/replay
# or from checkout: node cli.mjs --help
```

### Optional: install as a DSH plugin (ambient recording)

If you also want ambient recording via `DSH_REPLAY_STORE` whenever you invoke `dsh headless` directly:

```bash
dsh plugin --profile headless add @dsh-agent-rsi/replay
```

The package is `@dsh-agent-rsi/replay`. The installed recorder stays idle until `DSH_REPLAY_STORE` is set to an absolute path.

## Record a small task

Start in the root of a trusted Git repository with a tracked README. Snapshots default to a private per-repository store under `$DSH_HOME/replay-stores/<repo-hash>` (override with `--store` or `DSH_REPLAY_STORE`). For batch recordings across multiple benchmarks or synthetic datasets, pass `--project <name>` (and optional `--task <id>`) to isolate stores, recording indexes, and branch directories under `DSH_REPLAY_PROJECTS_DIR` (default `$DSH_HOME/replay-projects/<project>/`):

```bash
dsh-replay record "Read README.md once and give its first heading."

# Project-scoped recording & index (v0.2.1+)
dsh-replay record --project bench-a --task readme-heading "Read README.md once and give its first heading."
dsh-replay list
dsh-replay list --project bench-a --task readme-heading
```

The command runs `dsh headless`, captures checkpoints at the first `step/start` of each turn and every `step/end`, and outputs a single JSON object containing the session `id`, `store`, `finalText`, captured `checkpoints` list, and recording telemetry (`steps`, `modelCalls`, `attemptsWithoutMessage`, `toolCalls`, `toolErrors`, `usage`, and observed `model`; plus `project`, `task`, and `recordFile` when `--project` is used). Optional `--provider`, `--model`, and `--reasoning-effort` overrides align recording with branch evaluation. A failed capture is reported in `missingCheckpoints` and lets the task continue.

**Using a saved DeepSeek account?** Pass `--account` to `record` and `run`. This enables DSH's saved account services for that invocation and selects `deepseek-flash` without writing any token to disk:

```bash
dsh-replay record --account "Read README.md once and give its first heading."
```

You can also generate a standalone patch file with `dsh-replay recorder --out /path/to/patch.yml [--store DIR] [--account]` and pass it to `dsh headless --patch ...`.

## Inspect and branch

```bash
dsh-replay replay --id "$ID" --turn 1 --count 1 --text
dsh-replay replay --id "$ID" --event 0 --count 5
dsh-replay inspect --id "$ID"
# Add --project <name> when the session was recorded inside a project:
dsh-replay inspect --id "$ID" --project bench-a --tree
# Graded diagnostic projection, redaction, blobs & slicing (v0.4.0+):
dsh-replay inspect --id "$ID" --detail diagnostic --failed-only --blob-dir ./blobs
```

Turns start at 1 and events at 0. History includes the starting item. `--text` can expose sensitive message and tool output; `--detail diagnostic|detailed` redacts detected secrets and still strips hidden reasoning/thinking streams. When `--store` is omitted, `inspect` and `replay` automatically check the session's default store (or project store when `--project` is set); older sessions without a store can still be inspected.

Pick an existing checkpoint (`hasSnapshot: true`). When `--out` is omitted, `fork` and `run` create a fresh directory under `$DSH_HOME/replay-branches/` (or `<projectsDir>/<project>/branches/` when `--project` is set). If you pass `--out`, it must be a new directory whose parent exists, outside the source repository and snapshot store.

```bash
dsh-replay fork --id "$ID" --event "$CUT"
dsh-replay run --id "$ID" --event "$CUT" --max-steps 1
dsh-replay run --id "$ID" --turn 1 --max-steps 3
```

## Variant injection & controlled A/B testing

Inject controlled prompt, system instruction, model, reasoning-effort, or Cordis patch overrides at any checkpoint:

```bash
# Inject a steering hint at a step/end (or append to the original prompt at step/start)
dsh-replay run --id "$ID" --event "$CUT" --inject "Check edge cases before answering."

# Replace the prompt at a checkpoint, or add an agent-scoped system section / model override
dsh-replay run --id "$ID" --turn 1 --max-steps 3 --system "Keep answers under 3 lines." --model deepseek-reasoner

# Run a controlled baseline-vs-variant A/B test from the exact same checkpoint
dsh-replay compare --id "$ID" --event "$CUT" --name concise --inject "Answer concisely."

# Measure model variance with an A/A test (or repeat each arm in an A/B run)
dsh-replay compare --id "$ID" --event "$CUT" --repeats 2

# Or run 2–10 named arms from a JSON spec (or stdin via --json)
dsh-replay compare --id "$ID" --event "$CUT" --variants variants.json --max-steps 3
```

`compare` runs every arm in its own isolated checkout and child session (interleaving arms per repeat when `--repeats > 1`, up to 20 repeats / 50 total arms), attaches each arm's `workspaceDiff` against the immutable snapshot, and reports structured `comparison.deltas` (plus per-group `comparison.stability` when `--repeats > 1`), timing breakdowns, and `notRestored` fidelity boundaries.

| Action | Result |
| --- | --- |
| `record` | Run `dsh headless` with checkpoint recording enabled and return session ID and checkpoints (supports `--project` and `--task`) |
| `recorder` | Write a standalone Cordis patch file for manual `dsh headless --patch` recording |
| `list` | List recorded projects or sessions within `--project` (optionally filtered by `--task`), zero model calls |
| `inspect` | Event prefix through the inclusive endpoint, with snapshot indicators (`--project`, `--tree`) |
| `replay` | A window of recorded events or turns. No model calls |
| `fork` | Git checkout and persisted child session. No model calls |
| `run --turn` | Start from the first step checkpoint and resubmit (or inject/replace) the user input |
| `run --event` | At a first-step start, rerun the turn. At a step end, continue (or inject) after that step |
| `compare` | Run baseline + variant arms from the same checkpoint and compute metric and workspace diffs |

`--max-steps` defaults to 1 and applies to the root agent only; pass `--max-tree-steps N` to cap combined root + in-process local subagent steps (external out-of-process subagents are not intercepted). A step can include retries and several tools. `run` / `compare` keep top-level metrics root-scoped and attach additive `subagents`, `tree`, and DAG `graph` summaries (`inspect --tree` reads them offline from `subagent/catalog`). `record` also captures `subagentCheckpoints` for isolated turn-start replay (`validity: "isolated_subagent_start"`), and `subagents.items[]` includes fail-closed `writeActivity`, `workspaceAttribution`, and refined `concurrentWriters` flags. Check `status`, `toolErrors` and `finalText` before using a result. A completed model turn alone does not establish task success.

## Reproducibility limits

- DSH closes open turns when forking. A branch runs a **new turn conditioned on recorded history**. It does not reproduce the in-memory runtime or measure end-to-end performance. Branching after a final answer may elicit an extra response.
- Use the same `DSH_HOME`. Live runs support headless root sessions without a preset. Turn replay without `--prompt` requires one plain-text user message. The plugin does not submit later recorded user messages. Missing snapshots and unsupported boundaries fail explicitly.
- A private bare Git repository captures working copies of tracked paths and non-ignored untracked files (respecting `.gitignore`), including unstaged edits. Each snapshot is a standalone commit. Filters and Git attributes can affect checkout. Source history, staging state, gitignored files/dependencies, processes and databases are outside the snapshot. Submodules, symlinks and merge conflicts are rejected.
- Use small repositories without concurrent writers. Snapshots scan worktree paths synchronously. Protect the store like source code. A failure after checkout can leave a new directory or session. Review side effects before running a branch.

## Test from source

```bash
npm test
npm run test:smoke
# or both together:
npm run test:all
```

The smoke test runs real `dsh` and `git` with a synthetic model stream and the real file reader/writer in disposable profiles, and verifies variant injection, A/B workspace diffs, non-ignored untracked snapshots, standalone `npm install` (`dsh-replay`), and `dsh plugin add` tarball installation. For agent integration, see the [v1 contract](PROTOCOL.md).

`compare` also supports `--order-policy fixed|balanced_block` and `--order-seed <STR>` to deterministically rotate repeat blocks (`AB/BA`, cyclic rotation for `K >= 3`) while preserving logical `arms[]` order, stamping `role` / `pairKey` / `scheduling`, and returning `baselineMissing: true` if the baseline arm fails.
