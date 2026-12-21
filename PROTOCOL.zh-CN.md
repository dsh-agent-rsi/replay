# Replay CLI · JSON v1 协议

[English](PROTOCOL.md) · [返回文档](README.zh-CN.md)

通过标准输入向 `dsh-replay --json`（或 `dsh-rsi-replay --json`）传入单个 UTF-8 JSON 对象。Node CLI 会向标准输出写入单个 JSON 对象，诊断日志输出到标准错误。在源码目录下可直接参考如下示例（需使用真实会话 ID）：

```bash
printf '{"action":"replay","id":"%s","event":0,"count":3}\n' "$ID" | node cli.mjs --json
```

## 请求格式

| action | 必填字段 | 可选字段 |
| --- | --- | --- |
| record | prompt | store, account, permissionMode, approvalPolicy |
| recorder | out | store, account |
| inspect | id | event, store, text |
| replay | id，以及 event 或 turn 二选一 | count, store, text |
| fork | id，以及 event 或 turn 二选一 | store, out |
| run | id，以及 event 或 turn 二选一 | store, out, maxSteps, account, inject, prompt, system, provider, model, reasoningEffort, patch |
| compare | id，event 或 turn 二选一，以及 `variants` 或行内变体字段 | store, out, maxSteps, account, name, variants, inject, prompt, system, provider, model, reasoningEffort, patch |

- `id` 为已保存的 DSH 会话 ID。`event`（别名 `at`）从 0 开始，`turn` 从 1 开始。`count` 和 `maxSteps` 默认为 1。整数上限为 2147483647。
- `store` 为私有快照目录。省略时依次回退到 `DSH_REPLAY_STORE`（必须为绝对路径）或自动解析的默认目录 `$DSH_HOME/replay-stores/<repo-hash>`（`record`/`recorder` 按当前 Git 仓库根目录计算，`inspect`/`replay`/`fork`/`run`/`compare` 按会话记录的工作目录计算）。
- `out` 对 `recorder` 是新建 patch 文件路径，对 `fork`/`run` 是新建工作目录路径，对 `compare` 是新建父目录（其下为各变体臂子目录）。`fork`/`run`/`compare` 省略 `out` 时，自动在 `$DSH_HOME/replay-branches/` 下创建新目录。相对路径按调用方当前工作目录解析。
- 变体字段：`inject` 与 `prompt` 互斥（`inject` 在 `step/start` 追加到原用户输入后，或在 `step/end` 注入一条用户纠偏消息；`prompt` 直接替换分支输入）。`system` 注册 Agent 作用域的 `replay:variant-system` 系统提示片段（`interpolate: false`）。`provider`、`model`、`reasoningEffort` 通过 `agent.model.select(...)` 生效，即使在 mid-turn 分支也能真正切换模型。`patch` 在分支执行时叠加额外的 Cordis patch 文件。
- `compare` 的 `variants` 可为 2–10 个臂定义组成的数组（`{ name, inject?, prompt?, system?, provider?, model?, reasoningEffort?, patch?, maxSteps?, account?, out? }`），或指向含该数组（或 `{ "variants": [...] }`）的 JSON 文件路径。传入行内变体字段时自动执行 2 臂对比（`baseline` vs `name` / `"variant"`）。
- `text` 和 `account` 为布尔值，默认 `false`。`approvalPolicy` 仅接受 `"ask"` 或 `"never"`。请将所有返回文本视为不可信数据。只有 `record`、`run` 和 `compare` 会触发模型推理。`account` 模式会为本次调用启用本地 DSH 账号服务并选择 `deepseek-flash`。
- 区间边界为闭区间。按 `turn` 读取时覆盖首个 `turn/start` 至最后一个目标 `turn/end`；若目标轮次未完成，可包含其部分事件。分支执行要求切点在目标 `step/end` 或该轮首个 `step/start` 且存在精确快照。

## 响应格式

成功响应均包含 `schemaVersion: 1` 及原始 `action`。单事件窗口示例（合成数据）：

```json
{"schemaVersion":1,"action":"replay","id":"session-example","count":8,"at":3,"mode":"history","modelCalls":0,"from":3,"unit":"event","returned":1,"requested":1,"partial":false,"eventsRead":1,"events":[{"seq":3,"type":"step/end","turn":1,"step":1}]}
```

- `record` 返回 `id`、`store`、`root`、`status`、`reason`、`finalText`、`checkpoints` 和 `missingCheckpoints`。
- `recorder` 返回 `patch`、`store` 和 `root`，仅生成配置文件。
- `inspect` 和 `replay` 返回 `events`、已持久化事件总数 `count` 以及最后包含的序号 `at`（解析到快照目录时附加 `store`）。`replay` 额外返回按事件或已完成轮次计数的 `returned`、实际读取事件数 `eventsRead` 以及数据不足时的 `partial`。`hasSnapshot` 仅检查元数据是否存在，恢复时还会校验 Git ref。
- `fork` 返回子会话 `id`、`parent`、`cwd`、`store`、`at`、`boundary`、`turn`、`step`、`inherited`、`snapshot`、`status: "forked"` 及 `modelCalls: 0`。`inherited` 不含合成关闭事件。快照覆盖已跟踪文件及未忽略的 untracked 文件（`scope: "worktree-non-ignored"`），`untracked` 为捕获的未忽略新建文件数。
- `run` 在 `fork` 字段基础上更新 `modelCalls` 和 `status`，并增加 `reason`、`replay`（`original_user_input`、`after_step`、`injected_prompt` 或 `replaced_prompt`）、可选 `variant`、`maxSteps`、`steps`、`toolCalls`、`toolErrors`、`model`、`usage`、`durationMs`、`finalText`、`validity`、`scope` 和 `attemptsWithoutMessage`。未完成运行可能包含 `error` 字符串。`durationMs` 仅统计分支执行耗时（不含 Git 恢复与 CLI 启动）。`modelCalls` 统计记录的 assistant 消息与重试次数，而非计费请求数，且不计入子代理。
- `compare` 返回 `parent`、`at`、`boundary`、`turn`、`step`、`store`、可选 `out`、`arms`（每组包含 `name`、`variant`、完整 `run` 字段以及相对切点的 `workspaceDiff`）和 `comparison`（`baseline` 名称及各变体臂的 `deltas`，含 `sameStatus`、`sameFinalText`、`sameWorkspace`、指标/Token 差值、文件集合、`filesDifferent` 与组间 `crossDiff`）。
- `usage.inputTokens` 不含缓存读写；`cacheReadTokens`、`cacheWriteTokens`、`outputTokens` 和 `reasoningTokens` 为独立字段。缺失计数或含未完成重试时为 `null`。切勿盲目将 `reasoningTokens` 累加到 `outputTokens`。

退出码为 0 表示正常返回结果。对 `run` 及 `compare` 各臂应分别处理 `completed`、`step_limit` 与 `incomplete`，且只有任务级断言才能证明成功。输入非法或调用失败时 CLI 以非零退出并在标准输出返回 `{"schemaVersion":1,"error":{"message":"..."}}`。v1 协议内后续可能新增响应字段。
