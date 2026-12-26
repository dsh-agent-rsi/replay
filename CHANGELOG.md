# Changelog

All notable changes to `@dsh-agent-rsi/replay` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.5.0] - 2026-12-26

### Added
- Deterministic balanced-block execution scheduling (`ORDER_POLICIES`: `"fixed" | "balanced_block"`, CLI `--order-policy` and `--order-seed`, JSON `orderPolicy`/`orderSeed`) for `compare`, using SHA-256 seeded cyclic block rotation while preserving logical `arms[]` display order and legacy `"fixed"` default.
- Explicit arm identity metadata (`role`: `"baseline" | "treatment"`, `executionIndex`, `blockIndex`, `pairKey`) and top-level `scheduling` provenance (`plannedOrder`, `actualOrder`, `positionCounts`, `blockBalanceComplete`, `coldStart`, `cacheVisibility`) on full, progress, and partial `compare` payloads.
- Explicit `baselineGroup` lookup in `buildComparison` (`compare.mjs`), returning `{ baseline, baselineMissing: true, deltas: [] }` instead of promoting a treatment arm when the baseline arm is absent or failed during partial recovery.

## [0.4.0] - 2026-12-24

### Added
- Graded diagnostic trace projection (`diagnostics.mjs`) for `dsh-replay inspect` via `--detail summary|diagnostic|detailed` (preserving default `summary` compatibility).
- Mandatory secret redaction across env secrets, Bearer/Authorization headers, common API token prefixes, PEM blocks, and sensitive JSON keys (hidden reasoning/thinking streams remain stripped at every detail level).
- UTF-8 codepoint-safe payload truncation with content-addressed blob persistence (`--max-payload-bytes`, `--blob-dir`) and composable trace slicing (`--step`, `--step-from`, `--step-to`, `--tools`, `--failed-only`, `--subagent`).
- `record` telemetry (`model`, `provider`, `usage`, `steps`, `modelCalls`, `toolCalls`, `toolErrors`) and `--provider` / `--model` / `--reasoning-effort` overrides on `record`.

### Changed
- Updated CI and release workflow tested DeepSeek Harness toolchain to `0.3.0-rc.5`.
- Aligned `README.md` and `README.zh-CN.md` positioning with AI-first experimental infrastructure.

### Fixed
- Preserved `agent-default-model` `provider` when partial `--model` / `--reasoning-effort` overrides are passed to `record` (`cli.mjs`, `plugin.mjs`), avoiding provider-missing Cordis patch failures.

## [0.2.1] - 2026-12-23

### Added
- First-class `--project <name>` support (`projects.mjs`) with isolated per-project stores (`<projectsDir>/<project>/stores/<repo-hash>`), default branch checkouts (`<projectsDir>/<project>/branches/`), and concurrency-safe atomic per-session recording indices (`<projectsDir>/<project>/records/<safe-id>.json`, `mode: 0o600`), configurable via absolute `DSH_REPLAY_PROJECTS_DIR` (default `$DSH_HOME/replay-projects`).
- Optional `--task <ID>` label on `record` and `list` (confined to `record`/`list` so it never collides with `eval`'s spec-derived `task`), plus strict lowercase 32-char Windows-safe project ID validation and `outside(root, projectDir)` worktree protection.
- New read-only `dsh-replay list [--project <NAME> [--task <ID>]]` JSON v1 action reporting projects, sorted recording summaries (excluding `finalText`), and bounded `corruptFiles` reasons (`invalid_json` | `invalid_record` | `id_mismatch`).
- Verified project membership checks on consuming actions (`inspect`, `replay`, `fork`, `run`, `compare`) matching both root and recorded `subagentCheckpoints`/`missingCheckpoints` session IDs strictly in `cli.mjs` (keeping `plugin.mjs` project-unaware), plus a helpful missing-snapshot hint when `--project`/`--store` is omitted.

### Fixed
- Replaced `git clone --branch <s-64hex-seq>` in `restore()` with `git init` + `git fetch` (via `file://` URL) + `git checkout -B replay FETCH_HEAD` (removing `FETCH_HEAD` afterward) and persisted `core.longpaths=true` in newly created bare snapshot stores and restored checkouts. Eliminates ~85 characters of Git ref/lockfile path overhead (`refs/remotes/origin/s-<64hex>-<seq>.lock`) to prevent Windows `update_ref failed` errors on deep output/archive directories.

## [0.2.0] - 2026-12-22

### Added
- Multi-agent full-tree accounting (`subagents`, `tree`) and execution DAG skeleton (`graph: { rootId, nodes, edges }` with optional `startTree`/`endTree` Git tree SHAs and conservative non-ancestor `concurrentWriters`), keeping top-level `steps`, `modelCalls`, `toolCalls`, `toolErrors`, `usage`, and `scope: "root_agent"` strictly backwards-compatible with JSON v1.
- Separate `provider` (live activation provider name) and `mode` (catalog mode) fields on `subagents.items`, with strict `null` usage propagation (`accountingComplete: false` on missing logs, retries, or unprojected external children).
- `--max-tree-steps N` (`maxTreeSteps` on `run`, `compare`, and per-arm `variants[]`) enforcing a combined root + in-process local subagent step budget via synchronous slot reservation in `agent/pre-step` (recording `limitScope: "tree"` when triggered).
- Offline `inspect --tree` (and auto-attach when non-inherited root events contain `subagent/catalog`), respecting `--event N` and skipping fork-inherited prefixes on both root and descendants.
- `comparison.deltas[].treeDelta` (including `subagentCountDelta` and 5-field `usageDelta`) when either arm carries `tree` metrics.
- Isolated subagent turn-start replay: `record` captures subagent `step/start, step 1` snapshots separately under `subagentCheckpoints`, and `run`/`compare` accept preset-free subagent session IDs at turn-start boundaries (re-admitting initial `agent-message` delegation input and reporting `validity: "isolated_subagent_start"`, `sourceOrigin: "subagent"`, `sourceParent`, and `sourceDepth`).
- Fail-closed lightweight subagent workspace write attribution: `subagents.items[]` now includes `writeActivity` (`"read_only" | "structured" | "opaque" | "unknown"`), `workspaceAttribution` (`"none" | "exact" | "path_filtered" | "ambiguous" | "unknown"`), optional `touchedPaths` / `opaqueTools`, and optional `workspaceDiff` (computed only when attribution is `"exact"` or `"path_filtered"` via literal Git pathspecs), factoring in overlapping root-window and lineage (ancestor and descendant) writes.

### Changed
- Narrowed `concurrentWriters` to flag only overlapping non-ancestor potential writers (read-only peers and provably disjoint structured-write peers are cleared, while opaque/shell/unknown tools, `~/` paths, `workspace-root/change`, catalog-only peers with unknown timing, missing logs, and overlapping paths fail closed). Downstream consumers reading `subagents.concurrentWriters` (including `eval`'s `arms[].resources.subagents.concurrentWriters`) will now see `false` where read-only or disjoint structured-write children previously triggered a false positive.

### Fixed
- Aligned `run`/`compare` completion waiting with `dsh headless` (`agent.whenIdle()` + `subagents?.waitForTreeWork(agent)`) so asynchronous subagents settle before the branch exits, and drained descendants safely in `finally`.
- Released reserved `agent/pre-step` budget slots when downstream middleware throws, aligned child stop-reason handling with DSH `SubagentStopReasonMap`, and preserved genuine root terminal outcomes when a tree cap fires only on a child.
- Included `tree.mjs` in `package.json` `files` so packed npm tarballs and `dsh plugin add` installs work standalone.
- Hardened Windows `.cmd`/`.bat` shim parsing and backslash-before-percent (`\%`) quoting in `cli.mjs`.
- Isolated temporary Git test repositories from global `commit.gpgSign=true` and switched Windows symlink test to a sibling directory junction in `selection.test.mjs`.

## [0.1.5] - 2026-12-22

### Added
- Top-level `producer: "dsh-agent-rsi/replay"` identifier on all JSON v1 responses and CLI error envelopes for unambiguous cross-tool detection (e.g. by `@dsh-agent-rsi/reader`).

### Changed
- Raised `compare --repeats` cap from 10 to 20 (and total expanded arms cap from 10 to 50) and interleaved execution by repeat round (`repeat 1` across variants, then `repeat 2`, etc.) to reduce temporal drift while keeping output `arms` in grouped order.

### Fixed
- Eliminated `--patch` TOCTOU drift between `variant.patchSha256` and executed patch content by freezing each unique patch file once at experiment start (preserving original directory anchoring for relative `./`/`../` plugin paths) and pre-validating it with boot-free `dsh --profile headless --dump-config --patch` before spending any model credits.
- Preserved completed arm results on mid-batch `compare` failure: the nonzero error JSON now includes `partial: true`, `completedArms`, `failedArm`, `pendingArms`, `timing`, and optional `comparison`, and persists incremental `.replay-progress.json` under `--out` during execution.
- Prevented `ENOBUFS` crashes on >64 MiB diffs by writing `git diff` patch output to a temporary file descriptor and reading only `maxPatchBytes + 1` bytes into memory.
- Fixed `snapshot.ignored` overcounting on nested ignored directories by switching to `git status --porcelain=v1 --ignored=matching --no-renames -z`.
- Reused each arm's computed final Git tree SHA (`workspaceDiff.tree`) in `compareWorkspaces` and `comparison.stability`, avoiding redundant Git tree recomputation across large repeated comparisons.

## [0.1.4] - 2026-12-21

### Added
- `compare --repeats N` (1–10, capped at 10 total arms) supporting pure A/A variance tests (`compare --id <ID> --turn <T> --repeats 2` with no variant) and repeated multi-arm A/B runs, tagging arms with `group` and `repeat` and reporting per-group `comparison.stability` (`allSameStatus`, `allSameFinalText`, `allSameWorkspace`).
- Snapshot completeness metadata: `snapshot.ignored` counts top-level gitignored entries skipped at capture time (using `git ls-files --directory`), and `fork`/`run`/`compare` declare `notRestored: ["gitignored_files", "env_vars", "external_side_effects"]`.
- Wall-clock phase timing breakdown (`timing`: `{ totalMs }` on `record`; `{ forkMs, runMs, totalMs }` on `run`; `{ forkMs, runMs, diffMs, totalMs }` on `compare`).
- Lightweight provenance fields on `record`, `run`, and `compare` responses: `engineVersion`, `startedAt`, `finishedAt`, and `variant.patchSha256` whenever a Cordis `--patch` file is used.

## [0.1.3] - 2026-12-21

### Fixed
- Fixed `workspaceDiff` and `compareWorkspaces` misreporting `sameWorkspace: true` when an agent executes `git commit` (or `git commit --amend`) inside a replay branch: `workspaceDiff` now diffs against the immutable checkpoint `snapshot.tree` / `snapshot.commit` (with `snapshots.git/objects` attached via `GIT_ALTERNATE_OBJECT_DIRECTORIES`), and `compareWorkspaces` compares final non-ignored Git trees directly across arms instead of relying on `HEAD`-relative changed-file lists.
- Isolated internal `git diff` calls with `--no-ext-diff --no-color --no-renames` and `-c commit.gpgSign=false` so user global Git settings (`diff.external`, `color.diff=always`, `commit.gpgSign=true`) cannot corrupt replay diffs or break tests.
- Fixed launching Windows Desktop DSH (Electron) and other `.cmd`/`.bat` wrappers installed under paths containing spaces (e.g. `C:\Users\<user>\AppData\Local\Programs\DeepSeek Harness\dsh.cmd`) by wrapping `cmd.exe /d /s /c` invocations with outer quotes and `windowsVerbatimArguments: true`, tightening `parseWin32Shim` to Node/npm/pnpm shims only, and preferring `.exe`/`.cmd`/`.bat` over extensionless POSIX shims when `DSH_BIN` specifies a path.
- Added Windows CI integration coverage for spaced Desktop-style `.cmd` wrappers and unit test isolation from global Git signing/hooks configuration.

## [0.1.2] - 2026-12-21

### Added
- Adaptive light/dark SVG cover banners (`assets/banner-light.svg`, `assets/banner-dark.svg`) and status badges in `README.md` and `README.zh-CN.md`, bundled in the npm package.
- Toolchain caching (`actions/cache@v6`) for `@deepseek-ai/dsh` and `pnpm` in `ci.yml` and `release.yml`, upgrading GitHub Actions to `v7`.

### Fixed
- Resolved Windows 8.3 short-path (`RUNNER~1`) and drive-case comparison mismatches by switching path canonicalization to `fs.realpathSync.native` and case-aware comparisons across CLI, plugin, runner, and snapshot helpers.
- Resolved Windows `MAX_PATH` (260-char) ref lock failures during branch checkout by enabling Git `core.longpaths=true` and shortening default branch directory names under `$DSH_HOME/replay-branches/`.
- Improved Windows `.cmd`/`.exe` shim resolution in `cli.mjs` to prefer `.exe`/`.cmd` over extensionless POSIX shims and resolve local `--prefix` `.bin` shims directly via Node.js.
- Used `/dev/null` in `compareWorkspaces` for cross-platform `git diff --no-index` compatibility on Git for Windows.

## [0.1.1] - 2026-12-21

### Added
- Chinese JSON v1 protocol documentation (`PROTOCOL.zh-CN.md`), bundled in the npm package.
- Automated GitHub Actions CI (`ci.yml`) and tag-driven release workflow (`release.yml`) with Ubuntu + Windows DSH verification, `CHANGELOG.md`-driven GitHub Release notes, tarball checksums, and npm OIDC Trusted Publishing with provenance.

### Changed
- Updated `README.md` and `README.zh-CN.md` installation instructions to prefer `npm install -g @dsh-agent-rsi/replay` and `dsh plugin --profile headless add @dsh-agent-rsi/replay`.
- Fixed navigation links between `PROTOCOL.md`, `PROTOCOL.zh-CN.md`, `README.md`, and `README.zh-CN.md` so language links switch cleanly between matching documents.

### Fixed
- Normalized `bin` paths in `package.json` (`cli.mjs`) to eliminate npm publish manifest auto-correction warnings.

## [0.1.0] - 2026-12-21

### Added
- Pure-Node cross-platform CLI (`dsh-replay` and `dsh-rsi-replay`) supporting Linux, macOS, and Windows with no PowerShell requirement.
- First-class `record` command to run `dsh headless` with checkpoint capture and return session ID, store path, final text, and captured checkpoints as JSON v1.
- Automatic default snapshot store (`$DSH_HOME/replay-stores/<repo-hash>`) and branch output directories (`$DSH_HOME/replay-branches/`), allowing `inspect`, `replay`, `fork`, `run`, and `compare` from outside the source repository without mandatory `--store` or `--out` flags.
- Event and turn inspection (`inspect`, `replay`), isolated Git checkout branching (`fork`), and bounded branch execution (`run --max-steps`).
- Controlled variant injection on `run`: prompt steering/append (`--inject`), prompt replacement (`--prompt`), agent-scoped system prompt sections (`--system`), mid-session model and reasoning-effort overrides (`--provider`, `--model`, `--reasoning-effort`), and extra Cordis patch overlays (`--patch`).
- Multi-arm controlled A/B comparison (`compare`) supporting both 2-arm CLI shortcuts (`baseline` vs variant) and 2–10 arm JSON specs (`--variants`), with per-arm `workspaceDiff`, metric/usage deltas, and cross-worktree `crossDiff`.
- Git bare-repository snapshots capturing tracked paths and non-ignored untracked files (`scope: "worktree-non-ignored"`), respecting `.gitignore` while rejecting submodules, symlinks, and unresolved merges.
- Pure-Node unit and real-DSH end-to-end integration test suite (`npm run test:all`) covering standalone npm installation and `dsh plugin add` installation.
