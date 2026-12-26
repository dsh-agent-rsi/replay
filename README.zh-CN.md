<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/banner-dark.svg">
  <img alt="DSH Replay — Git 快照、确定性分叉与受控 A/B 变体实验引擎" src="./assets/banner-light.svg">
</picture>

<div align="center">
  <p>
    <a href="README.md">English</a> |
    <strong>简体中文</strong> |
    <a href="PROTOCOL.zh-CN.md">JSON 协议 (v1)</a> |
    <a href="CHANGELOG.md">更新日志</a>
  </p>
  <p>
    <a href="https://www.npmjs.com/package/@dsh-agent-rsi/replay"><img src="https://img.shields.io/npm/v/%40dsh-agent-rsi%2Freplay?style=flat&logo=npm&color=cb3837" alt="npm 版本"></a>
    <a href="https://github.com/dsh-agent-rsi/replay/actions/workflows/ci.yml"><img src="https://github.com/dsh-agent-rsi/replay/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI 状态"></a>
    <a href="https://github.com/dsh-agent-rsi/replay"><img src="https://img.shields.io/github/stars/dsh-agent-rsi/replay?style=flat&logo=github" alt="GitHub stars"></a>
    <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/node-%3E%3D22-339933?logo=node.js&logoColor=white" alt="Node.js 22+"></a>
    <a href="https://github.com/deepseek-ai/deepseek-harness"><img src="https://img.shields.io/badge/DSH-0.3.x-4D6BFE" alt="DeepSeek Harness 0.3.x"></a>
    <a href="./LICENSE"><img src="https://img.shields.io/github/license/dsh-agent-rsi/replay" alt="MIT 许可"></a>
  </p>
</div>

# DSH Replay

[DSH Agent RSI](https://github.com/dsh-agent-rsi)（AI-first、Agent-native 递归自我改进实验基础设施）的**受控实验与反事实分支工具**（详见[设计理念](https://dsh-agent-rsi.github.io/zh-CN/introduction/design-philosophy.html)）。

通过 Turn 或 Event 查看 DeepSeek Harness 的历史轨迹。录制时，插件将 DSH 事件与 Git 快照关联起来（并输出 `steps`、`modelCalls`、`attemptsWithoutMessage`、`toolCalls`、`toolErrors`、`usage` 与观测到的 `model` 遥测，支持可选 `--provider` / `--model` / `--reasoning-effort` 对齐）。重跑时，插件在新目录中创建独立分支，保留原会话、源文件和暂存区。

例如，某次任务第一步读取文件，第二步生成答案。按 Turn 重跑可以观察模型会不会再次读取同一个文件。选择第一步结束处的 Event，则可以让模型直接使用已记录的工具结果，观察它会如何回答。

> `replay` 和 `inspect` 只读历史。`record` 和 `run` 会使用模型额度，也可能调用真实工具。独立目录无法隔离凭据、网络、绝对路径和外部服务。

## 安装

支持 Linux、macOS 和 Windows，只需 DeepSeek Harness（`dsh` 0.3.0-rc.5）、Git 和 Node.js 22+，不再依赖 PowerShell。

### 推荐：独立安装 CLI

全局安装一次即可直接使用 `dsh-replay`（及兼容命令 `dsh-rsi-replay`）：

```bash
npm install -g @dsh-agent-rsi/replay
dsh-replay --help
```

也可以从 GitHub 或源码目录运行：

```bash
npm install -g github:dsh-agent-rsi/replay
# 或源码目录直接运行：node cli.mjs --help
```

### 可选：作为 DSH 插件安装（环境变量常驻录制）

如果你希望在直接调用 `dsh headless` 时通过 `DSH_REPLAY_STORE` 开启录制：

```bash
dsh plugin --profile headless add @dsh-agent-rsi/replay
```

包名为 `@dsh-agent-rsi/replay`。安装后默认不开启录制，只有显式设置绝对路径 `DSH_REPLAY_STORE` 时才会生效。

## 录制一次任务

在可信的小型 Git 仓库根目录执行。快照默认保存在仓库之外的 `$DSH_HOME/replay-stores/<repo-hash>`（也可用 `--store` 或 `DSH_REPLAY_STORE` 覆盖）。批量录制多类基准或合成数据时，可传入 `--project <name>`（及可选 `--task <id>`），自动将快照库、录制索引与分支目录隔离在 `DSH_REPLAY_PROJECTS_DIR`（默认 `$DSH_HOME/replay-projects/<project>/`）下：

```bash
dsh-replay record "读取一次 README.md，只返回第一个标题。"

# 按 project 分组录制与查询索引（v0.2.1+）
dsh-replay record --project bench-a --task readme-heading "读取一次 README.md，只返回第一个标题。"
dsh-replay list
dsh-replay list --project bench-a --task readme-heading
```

该命令会自动以录制模式启动 `dsh headless`，在每轮首个 `step/start` 和每个 `step/end` 保存快照，并在标准输出返回单个 JSON，包含会话 `id`、`store`、`finalText` 以及 `checkpoints` 列表（使用 `--project` 时额外返回 `project`、`task` 和 `recordFile`）。保存失败会记录在 `missingCheckpoints` 中，原任务仍可继续。

**如果使用桌面版已登录的 DeepSeek 账号**，直接给 `record` 和 `run` 加上 `--account` 即可（会为本次调用启用账号服务并选择 `deepseek-flash`，不会写入令牌）：

```bash
dsh-replay record --account "读取一次 README.md，只返回第一个标题。"
```

如需手工配合 `dsh headless --patch` 使用，也可通过 `dsh-replay recorder --out /path/to/patch.yml [--store DIR] [--account]` 生成一次性配置文件。

## 读取与重跑

```bash
dsh-replay replay --id "$ID" --turn 1 --count 1 --text
dsh-replay replay --id "$ID" --event 0 --count 5
dsh-replay inspect --id "$ID"
# 若会话录制在某个 project 下，请传入 --project：
dsh-replay inspect --id "$ID" --project bench-a --tree
# 分级诊断投影、自动脱敏、blob 落盘与轨迹切片（v0.4.0+）：
dsh-replay inspect --id "$ID" --detail diagnostic --failed-only --blob-dir ./blobs
```

Turn 从 1 开始，Event 从 0 开始，读取范围包含起点。省略 `--store` 时，`inspect` 和 `replay` 会自动查找该会话对应的默认快照目录（传 `--project` 时自动定位项目库）；已有会话即使没有快照也可查看。`--text` 会输出消息和工具结果中的文本，可能包含敏感内容；`--detail diagnostic|detailed` 会自动脱敏检测到的凭据并始终剔除隐藏推理/思维链流。

选择一个已有快照（`hasSnapshot: true`）的事件进行分叉或重跑。省略 `--out` 时，会自动在 `$DSH_HOME/replay-branches/`（或项目模式下的 `<projectsDir>/<project>/branches/`）下创建全新目录；若显式指定 `--out`，该目录必须尚未创建、其父目录已存在，且位于源仓库和快照目录之外。

```bash
dsh-replay fork --id "$ID" --event "$CUT"
dsh-replay run --id "$ID" --event "$CUT" --max-steps 1
dsh-replay run --id "$ID" --turn 1 --max-steps 3
```

## 变体注入与受控 A/B 对比

可在任意切点注入 prompt 提示、替换用户输入、附加 Agent 级 system prompt 片段、覆盖模型/推理强度或叠加自定义 Cordis `--patch`：

```bash
# 在 step/end 注入纠偏提示（在 step/start 时则追加到原用户输入末尾）
dsh-replay run --id "$ID" --event "$CUT" --inject "回答前先检查边界条件。"

# 替换提示词，或附加 system 约束与模型覆盖
dsh-replay run --id "$ID" --turn 1 --max-steps 3 --system "回答控制在 3 行以内。" --model deepseek-reasoner

# 从同一切点一键跑 baseline vs variant 受控 A/B 对比
dsh-replay compare --id "$ID" --event "$CUT" --name concise --inject "简洁回答。"

# 用 A/A 测试评估模型自身随机波动（也可与变体组合重复执行每组）
dsh-replay compare --id "$ID" --event "$CUT" --repeats 2

# 或通过 JSON 文件 / --json stdin 跑 2–10 组命名变体
dsh-replay compare --id "$ID" --event "$CUT" --variants variants.json --max-steps 3
```

`compare` 会为每组变体创建独立的工作区与子会话（`--repeats > 1` 时按 repeat 交替执行，上限 20 次重复 / 50 个总臂），输出各组相对不可变快照的 `workspaceDiff`，并汇总 `comparison.deltas`（`--repeats > 1` 时附带分组 `comparison.stability`）、各阶段耗时 `timing` 以及 `notRestored` 恢复边界声明。

| 操作 | 结果 |
| --- | --- |
| `record` | 一键以录制模式运行 `dsh headless`，返回会话 ID 与快照列表（支持 `--project` 与 `--task`） |
| `recorder` | 生成独立的 Cordis patch 文件，供手动 `dsh headless --patch` 使用 |
| `list` | 列出已录制的 project 列表或指定 `--project` 下的会话索引（可按 `--task` 过滤），不调用模型 |
| `inspect` | 读取从开头到指定事件的前缀，可附带快照标记（支持 `--project`、`--tree`） |
| `replay` | 定量读取历史事件或轮次，不调用模型 |
| `fork` | 恢复 Git 工作区，保存子会话，不调用模型 |
| `run --turn` | 从该轮第一步开始时的快照，重新提交（或注入/替换）用户输入 |
| `run --event` | 首步开始位置会重跑该轮，步骤结束位置会从该步之后继续（或注入提示） |
| `compare` | 从同一切点运行基线与多个变体臂，并计算指标与工作区差异 |

`--max-steps` 默认是 1，仅限制主 Agent 的执行步数；如需限制主 Agent 与进程内本地子 Agent 的合计步数，请传入 `--max-tree-steps N`（进程外子 Agent 不受拦截）。单步可以包含多次模型重试和多个工具调用。`run` / `compare` 保持顶层指标为主 Agent 口径，并附加 `subagents`、`tree` 与执行 DAG `graph`（`inspect --tree` 可从 `subagent/catalog` 离线读取）。`record` 同时采集 `subagentCheckpoints` 以支持子代理隔离重放（`validity: "isolated_subagent_start"`），`subagents.items[]` 附带 fail-closed 的 `writeActivity`、`workspaceAttribution` 与精细化的 `concurrentWriters` 标记。务必检查 `status`、`toolErrors` 和 `finalText`。即使一轮已完成，也需要独立验证任务是否成功。

## 复现边界

- DSH 会在分叉时结束原先未完成的轮次。分支执行是在**给定历史条件下开启新一轮**，无法完整复原运行时内存，也不能直接推断端到端性能。在最后一步之后分叉可能额外生成一次回答。
- 沿用录制时的 `DSH_HOME`。分支执行支持无预设的 headless 主会话。未使用 `--prompt` 覆盖时，按轮重跑仅支持单条纯文本用户输入，不会自动提交后续轮次的用户消息。缺失快照、非法切点会明确报错。
- 独立的 Git 裸库保存已跟踪路径及未被 `.gitignore` 忽略的新建（untracked）文件，包括未暂存修改。每个快照都是独立提交。Git 属性和过滤器可能改变检出内容。快照不含原始 Git 历史、暂存状态、被忽略的依赖/产物、后台进程和数据库。遇到子模块、符号链接和合并冲突会拒绝录制。
- 请在没有并发写入的小型仓库中使用。快照会同步扫描工作区路径，需按源码的敏感级别保管。恢复途中失败可能留下新目录或子会话。执行分支前请检查外部副作用。

## 从源码测试

```bash
npm test
npm run test:smoke
# 或一键运行全部测试：
npm run test:all
```

集成测试使用临时配置目录、真实 `dsh` 和 `git`、模拟模型流以及真实文件读写工具，覆盖变体注入、A/B 工作区差异对比、非忽略新建文件快照，以及独立 npm 安装（`dsh-replay`）与 `dsh plugin add` 两种安装链路。外部 Agent 可直接参考 [v1 JSON 协议](PROTOCOL.zh-CN.md)。

`compare` 同时支持 `--order-policy fixed|balanced_block` 与 `--order-seed <STR>`，对重复块做确定性循环轮转（`AB/BA` 及 `K >= 3` 循环轮转）并保持 `arms[]` 逻辑展示顺序，输出 `role` / `pairKey` / `scheduling`；若基线臂缺失或失败则返回 `baselineMissing: true`。
