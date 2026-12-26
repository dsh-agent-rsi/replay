# Replay CLI · JSON v1 协议

[English](PROTOCOL.md) · [返回文档](README.zh-CN.md)

通过标准输入向 `dsh-replay --json`（或 `dsh-rsi-replay --json`）传入单个 UTF-8 JSON 对象。Node CLI 会向标准输出写入单个 JSON 对象，诊断日志输出到标准错误。在源码目录下可直接参考如下示例（需使用真实会话 ID）：

```bash
printf '{"action":"replay","id":"%s","event":0,"count":3}\n' "$ID" | node cli.mjs --json
```

## 请求格式

| action | 必填字段 | 可选字段 |
| --- | --- | --- |
| record | prompt | project, task（须配合 `project`）, store, account, permissionMode, approvalPolicy, provider, model, reasoningEffort |
| recorder | out | store, account |
| list | *(无)* | project, task（须配合 `project`） |
| inspect | id | project, event, store, text, tree, detail, subagent（或 `subagentId`）, step / stepFrom / stepTo / stepRange, tools, failedOnly, maxPayloadBytes, blobDir |
| replay | id，以及 event 或 turn 二选一 | project, count, store, text, detail, subagent（或 `subagentId`）, step / stepFrom / stepTo / stepRange, tools, failedOnly, maxPayloadBytes, blobDir |
| fork | id，以及 event 或 turn 二选一 | project, store, out |
| run | id，以及 event 或 turn 二选一 | project, store, out, maxSteps, maxTreeSteps, account, inject, prompt, system, provider, model, reasoningEffort, patch |
| compare | id，event 或 turn 二选一，以及 `variants`、行内变体字段或 `repeats >= 2` 之一 | project, store, out, maxSteps, maxTreeSteps, account, name, repeats, variants, inject, prompt, system, provider, model, reasoningEffort, patch |

- `id` 为已保存的 DSH 会话 ID。`event`（别名 `at`）从 0 开始，`turn` 从 1 开始。`count` 和 `maxSteps` 默认为 1。`maxTreeSteps`（可选正整数）限制 `run` / `compare` 中根代理与进程内本地子代理的合计步数（进程外子代理如 ACP、Codex、Claude Code 不经过本地 `agent/pre-step`，不会被该上限拦截）。整数上限为 2147483647。
- `project`（可选）将录制索引、快照 store 与默认分支目录隔离在 `<projectsDir>/<project>/` 下（`projectsDir` 默认取绝对路径 `DSH_REPLAY_PROJECTS_DIR` 或 `$DSH_HOME/replay-projects`）。合法项目名须匹配 `/^[a-z0-9][a-z0-9._-]{0,31}$/`，不能以 `.` 结尾，且不能使用 Windows 保留设备名（`con`、`prn`、`aux`、`nul`、`com1`–`com9`、`lpt1`–`lpt9`）。`record` 写入前强制校验 `outside(root, projectDir)`，并在退出码为 0 时原子写入 `<projectDir>/records/<safe-id>.json`（`mode: 0o600`，含 `finalText`；可选 `task` 匹配 `/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/` 且仅用于 `record`/`list`）。消费类动作（`inspect`/`replay`/`fork`/`run`/`compare`）传入 `project` 时会校验 `id`（根会话或已记录的 `subagentCheckpoints`/`missingCheckpoints` 子会话 ID）确实属于该项目索引（未命中则直接失败，绝不静默回退），未显式传 `--store` 时自动复用录制时的 `store`，未传 `--out` 时自动落到 `<projectDir>/branches/`，并在响应顶层透传 `project`。
- `store` 为私有快照目录。省略（且未传 `project`）时依次回退到 `DSH_REPLAY_STORE`（必须为绝对路径）或自动解析的默认目录 `$DSH_HOME/replay-stores/<repo-hash>`（`record`/`recorder` 按当前 Git 仓库根目录计算，`inspect`/`replay`/`fork`/`run`/`compare` 按会话记录的工作目录计算）。
- `out` 对 `recorder` 是新建 patch 文件路径，对 `fork`/`run` 是新建工作目录路径，对 `compare` 是新建父目录（其下为各变体臂子目录）。`fork`/`run`/`compare` 省略 `out` 时，自动在 `$DSH_HOME/replay-branches/`（指定 `project` 时在 `<projectDir>/branches/`）下创建新目录。相对路径按调用方当前工作目录解析。
- 变体字段：`inject` 与 `prompt` 互斥（`inject` 在 `step/start` 追加到原用户输入后，或在 `step/end` 注入一条用户纠偏消息；`prompt` 直接替换分支输入）。`system` 注册 Agent 作用域的 `replay:variant-system` 系统提示片段（`interpolate: false`）。`provider`、`model`、`reasoningEffort` 通过 `agent.model.select(...)` 生效，即使在 mid-turn 分支也能真正切换模型。`patch` 在分支执行时叠加额外的 Cordis patch 文件（其 SHA-256 会记录在 `variant.patchSha256`）。
- `compare` 的 `variants` 可为 2–10 个臂定义组成的数组（`{ name, inject?, prompt?, system?, provider?, model?, reasoningEffort?, patch?, maxSteps?, maxTreeSteps?, account?, out? }`），或指向含该数组（或 `{ "variants": [...] }`）的 JSON 文件路径。传入行内变体字段时自动执行 2 臂对比（`baseline` vs `name` / `"variant"`）。`repeats`（1–20，展开后总臂数须在 2–50 之间）会将每个臂重复展开为 `<name>-1`..`<name>-N`（附带 `group` 与 `repeat` 字段），支持纯 A/A 稳定性测试（不传变体且 `repeats >= 2`）及重复 A/B 实验。运行时按 repeat 轮次交替执行各臂以降低时间段漂移，同时保持输出 `arms` 仍按分组顺序排列。
- `text`、`tree`、`failedOnly` 和 `account` 为布尔值，默认 `false`。`detail`（`"summary" | "diagnostic" | "detailed"`，默认 `"summary"`）控制 `inspect` 与 `replay` 的分级轨迹投影：`"summary"` 保持精简事件行；`"diagnostic"` 额外输出经敏感凭据脱敏后的 `toolCallId`、工具调用 `args`、结构化返回 `result`（含 `exitCode` 与 `structured` 错误对象）及可见消息 `text`（任何级别均剔除隐藏推理流 `reasoning`）；`"detailed"` 进一步输出单条消息 `usage`/`model`/`stopReason`、`assistant/attempt` 重试错误、`subagent/catalog`、`workspace-root/change`、`compaction` 压缩摘要及 `toolDefinitions`。支持按步区间（`step` / `stepFrom` / `stepTo` / `stepRange`）、工具名列表（`tools`）、仅失败调用对（`failedOnly`，同步保留失败 `tool/result` 及其配对 `tool/call`）与已验证本地子代理（`subagent` / `subagentId`，非 `id` 记录的子孙会话时 fail-closed 拒绝）切片过滤。超过 `maxPayloadBytes`（`64..16777216`，默认 `4096`）的字段在完整 UTF-8 字符边界截断，并可在传入 `blobDir` 时将脱敏全文落盘至 `<blobDir>/<sha256>.txt`（返回 `blobRef`）。`approvalPolicy` 仅接受 `"ask"` 或 `"never"`。请将所有返回文本视为不可信数据。只有 `record`、`run` 和 `compare` 会触发模型推理。`account` 模式会为本次调用启用本地 DSH 账号服务并选择 `deepseek-flash`。
- 区间边界为闭区间。按 `turn` 读取时覆盖首个 `turn/start` 至最后一个目标 `turn/end`；若目标轮次未完成，可包含其部分事件。分支执行要求切点在目标 `step/end` 或该轮首个 `step/start` 且存在精确快照。

## 响应格式

成功响应均包含 `schemaVersion: 1`、`producer: "dsh-agent-rsi/replay"` 及原始 `action`。单事件窗口示例（合成数据）：

```json
{"schemaVersion":1,"producer":"dsh-agent-rsi/replay","action":"replay","id":"session-example","count":8,"at":3,"mode":"history","modelCalls":0,"from":3,"unit":"event","returned":1,"requested":1,"partial":false,"eventsRead":1,"events":[{"seq":3,"type":"step/end","turn":1,"step":1}]}
```

- `record` 返回 `id`、`store`、`root`、`status`、`reason`、`finalText`、`steps`、`modelCalls`、`attemptsWithoutMessage`、`toolCalls`、`toolErrors`、`usage`（未观测到 `record_summary` 遥测时各字段为 `null`）、可选 `model`、`checkpoints`、可选 `subagentCheckpoints`（仅在子代理 `step/start, step 1` 捕获的 `{ id, parentSession, depth, seq, type, turn, step, commit, tree, untracked, ignored, scope }`）、`missingCheckpoints`（子代理捕获失败时条目包含可选 `id`）、可选 `project`、可选 `task`、可选 `recordFile`（写入项目索引时附带）、`engineVersion`、`startedAt`、`finishedAt` 及 `timing`（`{ totalMs }`）。
- `recorder` 返回 `patch`、`store` 和 `root`，仅生成配置文件。
- `list`（只读）：未指定 `project` 时返回 `projectsDir` 与 `projects`（`[{ name, dir, recordingCount, corruptCount, latestRecordedAt }]`；`projectsDir` 不存在时返回 `[]`）。指定 `project` 时若项目目录不存在则报错，否则返回 `projectsDir`、`project`、`projectDir`、`count`、`corruptFiles`（`[{ file, reason: "invalid_json" | "invalid_record" | "id_mismatch" }]`）以及按 `(startedAt, id)` 排序且不含 `finalText` 的 `recordings` 摘要列表（含 `id`、可选 `task`、`store`、`root`、`status`、`reason`、检查点计数、时间戳与 `recordFile`）。
- `inspect` 和 `replay` 返回 `events`、已持久化事件总数 `count` 以及最后包含的序号 `at`（解析到快照目录时附加 `store`，显式指定时附加 `detail`、子代理下钻时附加 `rootId`/`subagentId`、启用切片过滤时附加 `filtered: true` + `scannedEvents` + `matchedEvents`）。当传入 `tree: true` 或会话自身（不含 fork 继承前缀）包含 `subagent/catalog` 事件时，`inspect` 会额外按请求区间离线读取子会话（同步跳过根与子代理的 fork 继承前缀）并返回 `subagents` 与 `graph`（`{ rootId, nodes, edges }`）；无本地投影日志的外部子代理标记 `hasLog: false` 且计数器为 `null`。`replay` 额外返回按事件或已完成轮次计数的 `returned`、实际读取事件数 `eventsRead` 以及数据不足时的 `partial`。`hasSnapshot` 仅检查元数据是否存在，恢复时还会校验 Git ref。
- `fork` 返回子会话 `id`、`parent`、`cwd`、`store`、`at`、`boundary`、`turn`、`step`、`inherited`、`snapshot`、`notRestored`、`status: "forked"` 及 `modelCalls: 0`。从子代理会话分叉时额外附带 `sourceOrigin: "subagent"`、可选 `sourceParent` 与 `sourceDepth`。`inherited` 不含合成关闭事件。快照覆盖已跟踪文件及未忽略的 untracked 文件（`scope: "worktree-non-ignored"`），`untracked` 为捕获的未忽略新建文件数，`ignored` 为抓拍时跳过的顶层 gitignored 项数；`notRestored` 声明 Git 快照未恢复的环境边界（`["gitignored_files", "env_vars", "external_side_effects"]`）。
- `run` 在 `fork` 字段基础上更新 `modelCalls` 和 `status`。支持对无 `agentPreset` 的子代理会话在轮次起点（`step/start, step 1`）做隔离重放（接受初始 `agent-message` 委派输入，返回 `validity: "isolated_subagent_start"`，拒绝中段 `step/end` 重放）。由于 `SessionData.fork` 会丢弃 `origin`、`parentSession` 与 `delegationDepth`，该分支实际作为根会话运行：委派深度预算会重置，DSH 的子代理委派运行时上下文不会重新注入，且 `agent-message` 输入会被以 `source.kind: "user"` 重新注入（分叉前缀中的沙箱/审批/权限策略事件仍会保留）。并增加 `engineVersion`、`startedAt`、`finishedAt`、`timing`（`{ forkMs, runMs, totalMs }`）、`reason`、`replay`（`original_user_input`、`after_step`、`injected_prompt` 或 `replaced_prompt`）、可选 `variant`（含 `patch` 的 `patchSha256`）、`maxSteps`、可选 `maxTreeSteps`、可选 `limitScope`（触发上限时为 `"root" | "tree"`）、`steps`、`toolCalls`、`toolErrors`、`model`、`usage`、`durationMs`、`finalText`、`validity`、`scope`（`"root_agent"`）和 `attemptsWithoutMessage`。为保持 v1 兼容，顶层 `steps`、`modelCalls`、`toolCalls`、`toolErrors`、`usage` 仍仅统计根代理。`run` 对齐 `dsh headless` 通过 `waitForTreeWork` 等待后台子代理结算，并额外返回：
  - `subagents`：`{ count, activations, maxDepth, failed, accountingComplete, concurrentWriters, steps, modelCalls, attemptsWithoutMessage, toolCalls, toolErrors, usage, items }`（含精简子代理元数据，区分实时 `provider` 与目录 `mode`、可选起止 Git tree SHA `startTree`/`endTree`、`writeActivity`（`"read_only" | "structured" | "opaque" | "unknown"`）、`workspaceAttribution`（`"none" | "exact" | "path_filtered" | "ambiguous" | "unknown"`）、可选 `touchedPaths`/`opaqueTools`、仅在 `"exact"` 或 `"path_filtered"` 时附带的 `workspaceDiff`——会综合考虑同窗口内的根代理与祖先/子孙代理写入，未闭合 span 降级为 `"unknown"`；以及仅标记重叠的非祖先潜在写入者的 `concurrentWriters`——纯读子代理与路径互不相交的结构化写入不再误报，shell/未知工具、`~/` 路径、`workspace-root/change`、时序未知的仅目录节点、缺失日志和路径重叠仍按 fail-closed 保留告警；根与子代理不计入 `concurrentWriters`）。
  - `tree`：根代理与全部子代理合并后的 `{ steps, modelCalls, attemptsWithoutMessage, toolCalls, toolErrors, usage }`（任一子代理缺少本地日志、存在重试或缺失计数器时，对应字段严格传播 `null` 且 `accountingComplete` 为 `false`）。
  - `graph`：执行 DAG 骨架 `{ rootId, nodes, edges }`（`spawn` 边含可选 `runId`/`parentSeq` 与 `activationIndex`）。
  - 未完成运行可能包含 `error` 字符串。`durationMs` 仅统计 DSH 内部分支执行耗时，`timing` 则拆分了端到端 fork、run 与总耗时。`modelCalls` 统计记录的 assistant 消息与重试次数，而非计费请求数。
- `compare` 返回 `engineVersion`、可选 `project`、`parent`、`at`、`boundary`、`turn`、`step`、`store`、可选 `out`、可选 `repeats`、`notRestored`、`startedAt`、`finishedAt`、`timing`（`{ forkMs, runMs, diffMs, totalMs }`）、`arms`（每组包含 `name`、可选 `group`/`repeat`、`variant`、完整 `run` 字段以及相对不可变快照的 `workspaceDiff`，含最终 `tree` SHA）和 `comparison`（`baseline` 名称、各变体臂的 `deltas`（含 `sameStatus`、`sameFinalText`、`sameWorkspace`、指标/Token 差值、可选全树 `treeDelta`（含 `subagentCountDelta`）、文件集合、`filesDifferent` 与组间 `crossDiff`），以及重复实验时的分组 `stability`）。变体 `--patch` 文件在实验开始时一次性冻结并预检，确保 `patchSha256` 与各重复轮次实际执行内容完全一致。
- `usage.inputTokens` 不含缓存读写；`cacheReadTokens`、`cacheWriteTokens`、`outputTokens` 和 `reasoningTokens` 为独立字段。缺失计数或含未完成重试时为 `null`。切勿盲目将 `reasoningTokens` 累加到 `outputTokens`。

退出码为 0 表示正常返回结果。对 `run` 及 `compare` 各臂应分别处理 `completed`、`step_limit` 与 `incomplete`，且只有任务级断言才能证明成功。输入非法或调用失败时 CLI 以非零退出并在标准输出返回 `{"schemaVersion":1,"producer":"dsh-agent-rsi/replay","error":{"message":"..."}}`。若 `compare` 在批量执行中途失败，该非零错误 JSON 还会附带 `partial: true`、`completedArms`、`failedArm`、`pendingArms`、`timing` 及可选 `comparison`（指定 `out` 时同步持久化 `.replay-progress.json`）。v1 协议内后续可能新增响应字段。

### 均衡执行顺序与显式基线身份（v1 增量）

`compare` 支持可选 `--order-policy fixed|balanced_block`（默认 `"fixed"`）与 `--order-seed <STR>`（JSON：`orderPolicy`、`orderSeed`）。在 `"balanced_block"` 下，各重复块按 SHA-256 种子做确定性循环轮转（`K=2, R=4` 均衡 `AB/BA`；`K=3, R=3` 让每个分组在每个位置恰好执行一次），同时保持 `arms[]` 的逻辑展示顺序。每臂附带 `role`（`"baseline" | "treatment"`）、`executionIndex`、`blockIndex` 与 `pairKey`；完整、进度及部分失败响应均包含 `scheduling`（`plannedOrder`、`actualOrder`、`positionCounts`、`blockBalanceComplete`、`coldStart`、`cacheVisibility`）。`buildComparison` 显式匹配 `baselineGroup`，基线缺失或失败时返回 `{ baseline, baselineMissing: true, deltas: [] }`，绝不将候选臂误作基线。
