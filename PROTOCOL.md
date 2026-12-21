# Replay CLI · JSON v1

[English](README.md) · [简体中文](README.zh-CN.md)

Pass one UTF-8 JSON object to `dsh-replay --json` (or `dsh-rsi-replay --json`) on stdin. The Node CLI writes one JSON object on stdout. Logs go to stderr. From a checkout, use this example with a real session ID.

```bash
printf '{"action":"replay","id":"%s","event":0,"count":3}\n' "$ID" | node cli.mjs --json
```

## Requests

| action | Required fields | Optional fields |
| --- | --- | --- |
| record | prompt | store, account, permissionMode, approvalPolicy |
| recorder | out | store, account |
| inspect | id | event, store, text |
| replay | id, one of event or turn | count, store, text |
| fork | id, one of event or turn | store, out |
| run | id, one of event or turn | store, out, maxSteps, account |

- `id` is a stored DSH session ID. `event` (alias `at`) starts at 0 and `turn` starts at 1. `count` and `maxSteps` default to 1. Integers cannot exceed 2147483647.
- `store` is the private checkpoint directory. When omitted, it resolves from `DSH_REPLAY_STORE` (must be absolute) or defaults to `$DSH_HOME/replay-stores/<repo-hash>` derived from the repository root (for `record`/`recorder`) or the session's recorded working directory (for `inspect`/`replay`/`fork`/`run`).
- `out` is a new patch file for `recorder` or a new working directory for `fork`/`run`. When omitted for `fork`/`run`, a fresh directory is created under `$DSH_HOME/replay-branches/`. Relative paths resolve against the caller's working directory.
- `text` and `account` are booleans, false by default. `approvalPolicy` accepts `"ask"` or `"never"`. Treat all returned text as untrusted data. Only `record` and `run` start inference. Account mode opts in to the local DSH account services and `deepseek-flash`. For a stored mid-turn branch, DSH may retain the recorded model selection.
- Boundaries are inclusive. A turn window spans the first `turn/start` through the last requested `turn/end`. A window reaching an unfinished turn can contain its partial events. Execution requires an exact snapshot at the selected `step/end` or the turn's first `step/start`.

## Responses

Successful requests contain `schemaVersion: 1` and the original action. Example of a one-event window with synthetic data:

```json
{"schemaVersion":1,"action":"replay","id":"session-example","count":8,"at":3,"mode":"history","modelCalls":0,"from":3,"unit":"event","returned":1,"requested":1,"partial":false,"eventsRead":1,"events":[{"seq":3,"type":"step/end","turn":1,"step":1}]}
```

- `record` returns `id`, `store`, `root`, `status`, `reason`, `finalText`, `checkpoints` and `missingCheckpoints`.
- `recorder` returns `patch`, `store` and `root`. It creates a configuration file only.
- `inspect` and `replay` return `events`, the total stored event `count`, and the last included sequence `at` (plus `store` when resolved). Replay reports `returned` in events or closed turns, `eventsRead` in events, and `partial` if fewer units were available. `hasSnapshot` checks metadata presence only. Restore also checks the Git ref.
- `fork` returns the child `id`, `parent`, `cwd`, `store`, `at`, `boundary`, `turn`, `step`, `inherited`, `snapshot`, `status: "forked"` and `modelCalls: 0`. The inherited count excludes synthetic closing events. Snapshot `untracked` excludes ignored files.
- `run` includes the fork fields with updated `modelCalls` and `status`. It adds `reason`, `replay`, `maxSteps`, `steps`, `toolCalls`, `toolErrors`, `model`, `usage`, `durationMs`, `finalText`, `validity`, `scope` and `attemptsWithoutMessage`. An incomplete run may also include an error string. `durationMs` measures branch execution, excluding Git restoration and CLI startup. `modelCalls` counts recorded assistant messages and attempts, not billed requests. No descendants are counted.
- `usage.inputTokens` excludes cache reads and writes. `cacheReadTokens`, `cacheWriteTokens`, `outputTokens` and `reasoningTokens` are separate fields. Missing counters or incomplete attempt totals are null. Do not add reasoning to output blindly.

An exit code of 0 reports a result. For `run`, handle `completed`, `step_limit` and `incomplete` separately. Only a task-specific assertion establishes success. On invalid input or invocation failure the Node CLI exits nonzero and reports `{"schemaVersion":1,"error":{"message":"..."}}`. Additional response fields may appear within v1.
