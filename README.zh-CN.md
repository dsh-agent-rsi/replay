# DSH Replay

[English](README.md) · [JSON 协议](PROTOCOL.md) · [MIT 许可](LICENSE)

通过 Turn 或 Event 查看 DeepSeek Harness 的历史轨迹。录制时，插件将 DSH 事件与 Git 快照关联起来。重跑时，插件在新目录中创建独立分支，保留原会话、源文件和暂存区。

例如，某次任务第一步读取文件，第二步生成答案。按 Turn 重跑可以观察模型会不会再次读取同一个文件。选择第一步结束处的 Event，则可以让模型直接使用已记录的工具结果，观察它会如何回答。

> `replay` 只读历史。`run` 会使用模型额度，也可能调用真实工具。独立目录无法隔离凭据、网络、绝对路径和外部服务。

## 安装

已在 Windows、DeepSeek Harness 0.3.0-rc.4、PowerShell 7、Git、Node.js 22 下验证。请在 PowerShell 7.2 或更新版本中操作，确保能从命令行运行 `pwsh`、`dsh`、`git` 和 `node`。

```powershell
dsh plugin --profile headless add github:dsh-agent-rsi/replay
$homeDir = $env:DSH_HOME ?? (Join-Path $HOME '.dsh')
$cli = Join-Path $homeDir 'profiles/headless/node_modules/.bin/dsh-rsi-replay.cmd'
& $cli --help
```

包名为 `@dsh-agent-rsi/replay`。命令安装在 headless 配置目录内，默认不开启录制。也可直接在源码目录运行 `node cli.mjs --help` 或 `./replay.ps1`。

## 录制一次任务

在可信的小型 Git 仓库根目录执行。下例假设仓库已跟踪 README.md，并且 headless 已配置可用模型。每个项目建议使用独立的快照目录，放在仓库之外。

```powershell
$store = Join-Path $HOME 'replay-checkpoints'
$env:DSH_REPLAY_STORE = $store
try {
    $events = dsh headless --json '读取一次 README.md，只返回第一个标题。' |
        ForEach-Object { $_ | ConvertFrom-Json }
    $id = ($events | Where-Object type -eq 'session').sessionId
} finally {
    Remove-Item Env:DSH_REPLAY_STORE -ErrorAction SilentlyContinue
}
```

插件会在每轮首个 `step/start` 和每个 `step/end` 保存快照，并向标准错误输出事件序号与录制状态。保存失败时输出 `missing`，原任务仍可继续。

**如果使用桌面版已登录的 DeepSeek 账号**，可改用下面的一次性配置。先设置上面的 `$store`，不用设置环境变量。该方法也适用于源码模式。生成的文件会为本次调用启用 DSH 账号服务，选择 `deepseek-flash`，不包含令牌。后续执行 `run` 时也要加 `--account`。

```powershell
$patch = Join-Path $HOME 'replay-account.yml'
& $cli recorder --store $store --out $patch --account
dsh headless --patch $patch --json '读取一次 README.md，只返回第一个标题。'
```

将 DSH 返回的 sessionId 赋给 `$id`。配置文件必须使用新路径，会记录工作区和插件的绝对路径。移动目录后需重新生成。每次任务选择一种录制方式即可。

## 读取与重跑

```powershell
& $cli replay --id $id --turn 1 --count 1 --text
& $cli replay --id $id --event 0 --count 5
$view = & $cli inspect --id $id --store $store | ConvertFrom-Json
$points = $view.events | Where-Object hasSnapshot
$points | Format-Table seq,type,turn,step
```

Turn 从 1 开始，Event 从 0 开始，读取范围包含起点。已有会话即使没有快照也可查看。`--text` 会输出消息和工具结果中的文本，可能包含敏感内容。

从表中选择一个已有快照的事件。输出目录必须尚未创建，其父目录必须已存在，且位于源仓库和快照目录之外。

```powershell
$cut = ($points | Where-Object type -eq 'step/end' | Select-Object -First 1).seq
& $cli fork --id $id --event $cut --store $store --out "$HOME/replay-copy"
& $cli run --id $id --event $cut --max-steps 1 --store $store --out "$HOME/replay-after"
& $cli run --id $id --turn 1 --max-steps 3 --store $store --out "$HOME/replay-turn"
```

| 操作 | 结果 |
| --- | --- |
| `inspect` | 读取从开头到指定事件的前缀，可附带快照标记 |
| `replay` | 定量读取历史事件或轮次，不调用模型 |
| `fork` | 恢复 Git 工作区，保存子会话，不调用模型 |
| `run --turn` | 从该轮第一步开始时的快照，重新提交原始用户文本 |
| `run --event` | 首步开始位置会重跑该轮，步骤结束位置会从该步之后执行 |

`--max-steps` 默认是 1，限制主 Agent 的执行步数。单步可以包含多次模型重试和多个工具调用，子 Agent 另计。务必检查 `status`、`toolErrors` 和 `finalText`。即使一轮已完成，也需要独立验证任务是否成功。

## 复现边界

- DSH 会在分叉时结束原先未完成的轮次。分支执行是在**给定历史条件下开启新一轮**，无法完整复原运行时内存，也不能直接推断端到端性能。在最后一步之后分叉可能额外生成一次回答。
- 沿用录制时的 DSH_HOME。分支执行支持无预设的 headless 主会话。按轮重跑仅支持单条纯文本用户输入，不会自动提交后续轮次的用户消息。缺失快照、非法切点会明确报错。
- 独立的 Git 裸库保存已跟踪路径的工作区内容，包括未暂存修改。每个快照都是独立提交。Git 属性和过滤器可能改变检出内容。快照不含原始 Git 历史、暂存状态、未跟踪文件、被忽略的依赖、后台进程和数据库。遇到子模块、索引内符号链接和合并冲突会拒绝录制。
- 请在没有并发写入的小型仓库中使用。快照会同步扫描已跟踪文件，需按源码的敏感级别保管。恢复途中失败可能留下新目录或子会话。执行分支前请检查外部副作用。

## 从源码测试

```powershell
npm test
npm run test:smoke
$archive = npm pack --silent
./smoke.ps1 -Package $archive
```

集成测试使用临时配置目录、真实 DSH 和 Git、模拟模型流以及真实文件读取工具。安装测试还会验证归档包和 CLI。外部 Agent 可直接参考 [v1 JSON 协议](PROTOCOL.md)。
