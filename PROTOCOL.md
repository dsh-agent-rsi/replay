# Replay CLI · JSON v1

[简体中文](PROTOCOL.zh-CN.md) · [README](README.md)

Pass one UTF-8 JSON object to `dsh-replay --json` (or `dsh-rsi-replay --json`) on stdin. The Node CLI writes one JSON object on stdout. Logs go to stderr. From a checkout, use this example with a real session ID.

```bash
printf '{"action":"replay","id":"%s","event":0,"count":3}\n' "$ID" | node cli.mjs --json
```

## Requests

| action | Required fields | Optional fields |
| --- | --- | --- |
| record | prompt | store, account, permissionMode, approvalPolicy |
| recorder | out | store, account |
| inspect | id | event, store, text, tree |
| replay | id, one of event or turn | count, store, text |
| fork | id, one of event or turn | store, out |
| run | id, one of event or turn | store, out, maxSteps, maxTreeSteps, account, inject, prompt, system, provider, model, reasoningEffort, patch |
| compare | id, one of event or turn, and one of `variants`, inline variant option(s), or `repeats >= 2` | store, out, maxSteps, maxTreeSteps, account, name, repeats, variants, inject, prompt, system, provider, model, reasoningEffort, patch |

- `id` is a stored DSH session ID. `event` (alias `at`) starts at 0 and `turn` starts at 1. `count` and `maxSteps` default to 1. `maxTreeSteps` (optional positive integer) caps combined root + in-process local subagent steps on `run` / `compare` (external out-of-process subagents such as ACP, Codex, or Claude Code are not intercepted by local `agent/pre-step`). Integers cannot exceed 2147483647.
- `store` is the private checkpoint directory. When omitted, it resolves from `DSH_REPLAY_STORE` (must be absolute) or defaults to `$DSH_HOME/replay-stores/<repo-hash>` derived from the repository root (for `record`/`recorder`) or the session's recorded working directory (for `inspect`/`replay`/`fork`/`run`/`compare`).
- `out` is a new patch file for `recorder`, a new working directory for `fork`/`run`, or a new parent directory containing per-arm subdirectories for `compare`. When omitted for `fork`/`run`/`compare`, fresh directories are created under `$DSH_HOME/replay-branches/`. Relative paths resolve against the caller's working directory.
- Variant fields: `inject` and `prompt` are mutually exclusive (`inject` appends to the original prompt at `step/start` or injects a steering user message at `step/end`; `prompt` replaces the branch input). `system` registers an agent-scoped `replay:variant-system` system prompt section (`interpolate: false`). `provider`, `model`, and `reasoningEffort` call `agent.model.select(...)` so overrides apply even on mid-turn branches. `patch` passes an extra Cordis patch file to `dsh headless` during execution (its SHA-256 is recorded as `variant.patchSha256`).
- For `compare`, `variants` may be an array of 2–10 arm objects (`{ name, inject?, prompt?, system?, provider?, model?, reasoningEffort?, patch?, maxSteps?, maxTreeSteps?, account?, out? }`) or a path to a JSON file containing that array (or `{ "variants": [...] }`). Inline variant options run a 2-arm comparison (`baseline` vs `name` / `"variant"`). `repeats` (1–20, total expanded arms must stay within 2–50) repeats each arm as `<name>-1`..`<name>-N` (with `group` and `repeat` metadata), enabling pure A/A tests (`repeats >= 2` with no variant) and repeated A/B runs. Execution interleaves by repeat (`repeat 1` across all variants, then `repeat 2`, etc.) to reduce temporal drift while preserving grouped order in `arms`.
- `text`, `tree`, and `account` are booleans, false by default. `approvalPolicy` accepts `"ask"` or `"never"`. Treat all returned text as untrusted data. Only `record`, `run`, and `compare` start inference. Account mode opts in to the local DSH account services and `deepseek-flash`.
- Boundaries are inclusive. A turn window spans the first `turn/start` through the last requested `turn/end`. A window reaching an unfinished turn can contain its partial events. Execution requires an exact snapshot at the selected `step/end` or the turn's first `step/start`.

## Responses

Successful requests contain `schemaVersion: 1`, `producer: "dsh-agent-rsi/replay"`, and the original action. Example of a one-event window with synthetic data:

```json
{"schemaVersion":1,"producer":"dsh-agent-rsi/replay","action":"replay","id":"session-example","count":8,"at":3,"mode":"history","modelCalls":0,"from":3,"unit":"event","returned":1,"requested":1,"partial":false,"eventsRead":1,"events":[{"seq":3,"type":"step/end","turn":1,"step":1}]}
```

- `record` returns `id`, `store`, `root`, `status`, `reason`, `finalText`, `checkpoints`, `missingCheckpoints`, `engineVersion`, `startedAt`, `finishedAt`, and `timing` (`{ totalMs }`).
- `recorder` returns `patch`, `store` and `root`. It creates a configuration file only.
- `inspect` and `replay` return `events`, the total stored event `count`, and the last included sequence `at` (plus `store` when resolved). When `tree: true` or the session's own non-inherited events contain `subagent/catalog`, `inspect` also attaches offline `subagents` and `graph` (`{ rootId, nodes, edges }`) summaries read from persisted descendant logs within the requested `--event` prefix (skipping fork-inherited prefixes on both root and descendants; unprojected external children report `hasLog: false` and `null` counters). Replay reports `returned` in events or closed turns, `eventsRead` in events, and `partial` if fewer units were available. `hasSnapshot` checks metadata presence only. Restore also checks the Git ref.
- `fork` returns the child `id`, `parent`, `cwd`, `store`, `at`, `boundary`, `turn`, `step`, `inherited`, `snapshot`, `notRestored`, `status: "forked"` and `modelCalls: 0`. The inherited count excludes synthetic closing events. Snapshot captures tracked and non-ignored untracked files (`scope: "worktree-non-ignored"`); `untracked` counts captured non-ignored untracked files and `ignored` counts skipped top-level gitignored entries. `notRestored` lists environment boundaries not restored by Git snapshots (`["gitignored_files", "env_vars", "external_side_effects"]`).
- `run` includes the fork fields with updated `modelCalls` and `status`. It adds `engineVersion`, `startedAt`, `finishedAt`, `timing` (`{ forkMs, runMs, totalMs }`), `reason`, `replay` (`original_user_input`, `after_step`, `injected_prompt`, or `replaced_prompt`), optional `variant` (including `patchSha256` when `patch` is set), `maxSteps`, optional `maxTreeSteps`, optional `limitScope` (`"root" | "tree"` when capped), `steps`, `toolCalls`, `toolErrors`, `model`, `usage`, `durationMs`, `finalText`, `validity`, `scope` (`"root_agent"`), and `attemptsWithoutMessage`. Top-level `steps`, `modelCalls`, `toolCalls`, `toolErrors`, and `usage` remain root-agent scoped for v1 compatibility. `run` waits for progressing descendants via `waitForTreeWork` (matching `dsh headless`) and also attaches:
  - `subagents`: `{ count, activations, maxDepth, failed, accountingComplete, concurrentWriters, steps, modelCalls, attemptsWithoutMessage, toolCalls, toolErrors, usage, items }` (compact per-child metadata separating live `provider` from catalog `mode`, optional `startTree`/`endTree` Git tree SHAs, and conservative `concurrentWriters` flagging overlapping non-ancestor child activations — excluding root-vs-child).
  - `tree`: combined root + descendant `{ steps, modelCalls, attemptsWithoutMessage, toolCalls, toolErrors, usage }` (propagating `null` whenever any descendant lacks a readable local log, has retries, or misses a counter; `accountingComplete` is `false` in that case).
  - `graph`: execution DAG skeleton `{ rootId, nodes, edges }` (`spawn` edges with optional `runId`/`parentSeq` and `activationIndex`).
  - An incomplete run may also include an error string. `durationMs` measures branch execution inside DSH, while `timing` breaks down wall-clock fork, run, and total time. `modelCalls` counts recorded assistant messages and attempts, not billed requests.
- `compare` returns `engineVersion`, `parent`, `at`, `boundary`, `turn`, `step`, `store`, optional `out`, optional `repeats`, `notRestored`, `startedAt`, `finishedAt`, `timing` (`{ forkMs, runMs, diffMs, totalMs }`), `arms` (each arm's `name`, optional `group`/`repeat`, `variant`, full `run` fields, and `workspaceDiff` against the immutable snapshot including final `tree` SHA), and `comparison` (`baseline` name, `deltas` for each treatment arm including `sameStatus`, `sameFinalText`, `sameWorkspace`, metric/usage deltas, optional `treeDelta` covering full-tree step/tool/error/usage and `subagentCountDelta`, file sets, `filesDifferent`, and `crossDiff`, plus optional `stability` per repeated group). Variant `--patch` files are frozen and pre-validated once at experiment start so `patchSha256` always matches executed bytes across all repeats.
- `usage.inputTokens` excludes cache reads and writes. `cacheReadTokens`, `cacheWriteTokens`, `outputTokens` and `reasoningTokens` are separate fields. Missing counters or incomplete attempt totals are null. Do not add reasoning to output blindly.

An exit code of 0 reports a result. For `run` and `compare` arms, handle `completed`, `step_limit` and `incomplete` separately. Only a task-specific assertion establishes success. On invalid input or invocation failure the Node CLI exits nonzero and reports `{"schemaVersion":1,"producer":"dsh-agent-rsi/replay","error":{"message":"..."}}`. When `compare` fails mid-batch after preflight, the nonzero error JSON also includes `partial: true`, `completedArms`, `failedArm`, `pendingArms`, `timing`, and optional `comparison` (and persists `.replay-progress.json` under `out` if specified). Additional response fields may appear within v1.
