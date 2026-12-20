# DSH Replay

[简体中文](README.zh-CN.md) · [JSON protocol](PROTOCOL.md) · [MIT](LICENSE)

Inspect a DeepSeek Harness session by turn or event. Record Git checkpoints, then run a bounded branch in a new working directory. The original session, source files and staging area stay in place.

**Example.** A task reads a file, then answers. Replaying the whole turn lets the model read the file again. Branching just after the first step lets it answer using the recorded tool result. Use the second option to test what happens after a particular observation.

> `replay` reads history offline. `run` can spend model credits and invoke real tools. A separate working directory does not isolate credentials, network access, absolute paths or external services.

## Install

Tested on Windows with DeepSeek Harness 0.3.0-rc.4, PowerShell 7, Git and Node.js 22. Use PowerShell 7.2+ with `pwsh`, `dsh`, `git` and `node` on PATH. Installation targets the headless profile.

```powershell
dsh plugin --profile headless add github:dsh-agent-rsi/replay
$homeDir = $env:DSH_HOME ?? (Join-Path $HOME '.dsh')
$cli = Join-Path $homeDir 'profiles/headless/node_modules/.bin/dsh-rsi-replay.cmd'
& $cli --help
```

The package is `@dsh-agent-rsi/replay`. The installed recorder stays idle until you set `DSH_REPLAY_STORE`. The executable is local to the profile. You can also use a checkout directly with `node cli.mjs --help` or `./replay.ps1`.

## Record a small task

Start in the root of a trusted Git repository with a tracked README. Choose a private snapshot directory outside the repository. Use one store per project. The commands below use the configured headless model.

```powershell
$store = Join-Path $HOME 'replay-checkpoints'
$env:DSH_REPLAY_STORE = $store
try {
    $events = dsh headless --json 'Read README.md once and give its first heading.' |
        ForEach-Object { $_ | ConvertFrom-Json }
    $id = ($events | Where-Object type -eq 'session').sessionId
} finally {
    Remove-Item Env:DSH_REPLAY_STORE -ErrorAction SilentlyContinue
}
```

The recorder reports checkpoints on stderr at the first `step/start` of each turn and every `step/end`. A failed capture reports `missing` and lets the task continue.

**Using a saved DeepSeek account?** Instead of setting the environment variable, generate an explicit patch in a fresh file. This also works with a source checkout. The patch enables DSH's account services for this invocation and selects `deepseek-flash`. It does not contain your token. Pass `--account` to subsequent `run` commands too.

```powershell
$patch = Join-Path $HOME 'replay-account.yml'
& $cli recorder --store $store --out $patch --account
dsh headless --patch $patch --json 'Read README.md once and give its first heading.'
```

Use the session ID printed by DSH as `$id`. The patch stores absolute paths. Regenerate it after moving the workspace or plugin. Choose one recording method per task.

## Inspect and branch

```powershell
& $cli replay --id $id --turn 1 --count 1 --text
& $cli replay --id $id --event 0 --count 5
$view = & $cli inspect --id $id --store $store | ConvertFrom-Json
$points = $view.events | Where-Object hasSnapshot
$points | Format-Table seq,type,turn,step
```

Turns start at 1 and events at 0. History includes the starting item. `--text` can expose sensitive message and tool output. Older sessions can be inspected without a store.

Pick an existing checkpoint. Each output directory must be new, with an existing parent outside the source and snapshot store.

```powershell
$cut = ($points | Where-Object type -eq 'step/end' | Select-Object -First 1).seq
& $cli fork --id $id --event $cut --store $store --out "$HOME/replay-copy"
& $cli run --id $id --event $cut --max-steps 1 --store $store --out "$HOME/replay-after"
& $cli run --id $id --turn 1 --max-steps 3 --store $store --out "$HOME/replay-turn"
```

| Action | Result |
| --- | --- |
| `inspect` | Event prefix through the inclusive endpoint, with optional snapshot indicators |
| `replay` | A window of recorded events or turns. No model calls |
| `fork` | Git checkout and persisted child session. No model calls |
| `run --turn` | Start from the first step checkpoint and resubmit the original text input |
| `run --event` | At a first-step start, rerun the turn. At a step end, continue after that step |

`--max-steps` defaults to 1. A step can include retries and several tools. This limit applies to the root agent only. Check `status`, `toolErrors` and `finalText` before using a result. A completed model turn alone does not establish task success.

## Reproducibility limits

- DSH closes open turns when forking. A branch runs a **new turn conditioned on recorded history**. It does not reproduce the in-memory runtime or measure end-to-end performance. Branching after a final answer may elicit an extra response.
- Use the same DSH home. Live runs support headless root sessions without a preset. Turn replay requires one plain-text user message. The plugin does not submit later recorded user messages. Missing snapshots and unsupported boundaries fail explicitly.
- A private bare Git repository captures working copies of tracked paths, including unstaged edits. Each snapshot is a standalone commit. Filters and Git attributes can affect checkout. Source history, staging state, untracked files, ignored dependencies, processes and databases are outside the snapshot. Submodules, indexed symlinks and merge conflicts are rejected.
- Use small repositories without concurrent writers. Snapshots scan tracked paths synchronously. Protect the store like source code. A failure after checkout can leave a new directory or session. Review side effects before running a branch.

## Test from source

```powershell
npm test
npm run test:smoke
$archive = npm pack --silent
./smoke.ps1 -Package $archive
```

The smoke test runs real DSH and Git with a synthetic model stream and the real file reader in a disposable profile. The package test also installs the archive and checks the CLI. For an agent integration, see the [v1 contract](PROTOCOL.md).
