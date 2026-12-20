param([string]$Package)
$ErrorActionPreference = 'Stop'
if ($Package) { $Package = (Resolve-Path -LiteralPath $Package).Path }
if ($env:GIT_DIR -or $env:GIT_WORK_TREE -or $env:GIT_INDEX_FILE) { throw 'Run without Git path overrides' }
$base = Join-Path ([IO.Path]::GetTempPath()) ('dsh-replay-test-' + [guid]::NewGuid())
$original = $env:DSH_HOME
$previousStore = $env:DSH_REPLAY_STORE
$env:DSH_REPLAY_STORE = $null
$cli = Join-Path $PSScriptRoot 'replay.ps1'
$env:DSH_HOME = Join-Path $base 'home'
$source = Join-Path $base 'repo'
$store = Join-Path $base 'store'
$out = Join-Path $base 'branch'
$record = Join-Path $base 'record.yml'
$seed = Join-Path $base 'seed.yml'
[void](New-Item -ItemType Directory -Path $source)
Push-Location $source
try {
    git init --quiet
    Set-Content example.txt 'staged'
    git add -- example.txt
    Set-Content private.tmp 'untracked'
    if ($Package) {
        dsh plugin --profile headless add $Package
        if ($LASTEXITCODE -ne 0) { throw 'DSH package install failed' }
        $modules = Join-Path $env:DSH_HOME 'profiles/headless/node_modules'
        $cli = Join-Path $modules '@dsh-agent-rsi/replay/replay.ps1'
        $bin = Join-Path $modules '.bin/dsh-rsi-replay.cmd'
        $env:DSH_REPLAY_STORE = $store
        '[]' | Set-Content -LiteralPath $record -Encoding utf8
    } else {
        & $cli recorder -Store $store -Out $record
    }
    $plugin = (Join-Path $PSScriptRoot 'fixture.mjs').Replace('\','/').Replace("'", "''")
    @"
- id: headless-runner
  disabled: true
- insert:
    - id: seed-replay
      name: '$plugin'
"@ | Set-Content -LiteralPath $seed -Encoding utf8
    dsh headless --patch $record --patch $seed fixture
    if ($LASTEXITCODE -ne 0) { throw 'Seed failed' }
    $id = 'session-replay-test'
    if ($Package) {
        $req = @{action='replay';id=$id;turn=1;store=$store} | ConvertTo-Json -Compress
        $probe = $req | & $bin --json | ConvertFrom-Json
        if ($LASTEXITCODE -ne 0 -or $probe.schemaVersion -ne 1 -or !$probe.events[3].hasSnapshot) { throw 'Package CLI failed' }
    }
    $stream = (Join-Path $PSScriptRoot 'test-stream.mjs').Replace('\','/').Replace("'", "''")
    @"
- id: agent-default-model
  config:
    provider: replay-offline
    model: fixture
- insert:
    - id: test-stream
      name: '$stream'
"@ | Set-Content -LiteralPath "$env:DSH_HOME/profiles/headless/cordis.patch.yml" -Encoding utf8
    # Record a native two-step DSH turn. The second request must see the
    # inherited tool result, and not submit another read or a new prompt.
    Set-Content example.txt 'first'
    $native = dsh headless --patch $record --json 'Check the first version' | ForEach-Object { $_ | ConvertFrom-Json }
    if ($LASTEXITCODE -ne 0 -or $native[-1].text -ne 'observed first') { throw ($native | ConvertTo-Json -Depth 6 -Compress) }
    $nativeId = $native[-1].sessionId
    Set-Content example.txt 'second'
    $history = & $cli replay -Id $nativeId -Turn 1 -Store $store | ConvertFrom-Json
    $cut = ($history.events | Where-Object { $_.type -eq 'step/end' -and $_.step -eq 1 })[0]
    if (!$cut.hasSnapshot) { throw 'No checkpoint after native tool execution' }
    $after = & $cli run -Id $nativeId -Event $cut.seq -Store $store -Out "$base/native-after" | ConvertFrom-Json
    if ($after.status -ne 'completed' -or $after.finalText -ne 'observed first' -or $after.toolCalls -ne 0 -or
        $after.modelCalls -ne 1) { throw ($after | ConvertTo-Json -Depth 6 -Compress) }
    $again = & $cli run -Id $nativeId -Turn 1 -Store $store -Out "$base/native-again" -MaxSteps 2 | ConvertFrom-Json
    if ($again.status -ne 'completed' -or $again.finalText -ne 'observed first' -or $again.toolCalls -ne 1 -or
        $again.modelCalls -ne 2) { throw ($again | ConvertTo-Json -Depth 6 -Compress) }
    Write-Output "PASS: DSH recorded a 2-step turn. -Event $($cut.seq) executed 1 step, -Turn 1 executed 2."
    $run = & $cli run -Id $id -At 3 -Store $store -Out "$base/run" -MaxSteps 2 | ConvertFrom-Json
    if ($run.finalText -ne 'observed first' -or $run.toolErrors -ne 0 -or $run.steps -ne 2 -or
        $run.usage.inputTokens -ne 20 -or $run.status -ne 'completed') { throw ($run | ConvertTo-Json -Depth 6 -Compress) }
    $limit = & $cli run -Id $id -Turn 1 -Store $store -Out "$base/limit" -MaxSteps 1 | ConvertFrom-Json
    if ($limit.status -ne 'step_limit' -or $limit.steps -ne 1 -or $limit.toolCalls -ne 1) { throw ($limit | ConvertTo-Json -Compress) }
    $slice = & $cli replay -Id $id -At 2 -Count 2 | ConvertFrom-Json
    if ($slice.events.Count -ne 2 -or $slice.at -ne 3 -or $slice.events[0].text) { throw 'Bad event count' }
    $turn = & $cli replay -Id $id -Turn 1 -Count 2 -Text | ConvertFrom-Json
    if (!$turn.partial -or $turn.returned -ne 1 -or $turn.events[2].text -ne 'Check the first version') { throw 'Bad turn projection' }
    $view = & $cli inspect -Id $id -At 3 -Text -Store $store | ConvertFrom-Json
    if ($view.count -lt 7 -or $view.events.Count -ne 4 -or !$view.events[3].hasSnapshot -or
        $view.events[2].text -ne 'Check the first version') { throw 'Incorrect event projection' }
    $child = & $cli fork -Id $id -At 3 -Store $store -Out $out | ConvertFrom-Json
    if ($child.inherited -ne 4 -or $child.snapshot.untracked -ne 1) { throw 'Bad fork metadata' }
    if ((Get-Content "$out/example.txt") -ne 'first' -or (Test-Path "$out/private.tmp")) { throw 'Bad checkout' }
    if ((Get-Content example.txt) -ne 'second' -or (git show :example.txt) -ne 'staged') { throw 'Source modified' }
    $forked = & $cli inspect -Id $child.id | ConvertFrom-Json
    if ($forked.events[2].text -or $forked.events[4].type -ne 'session/end-seed') { throw 'Bad child events' }
    foreach ($case in @(
        @{ At = 3; Store = $store; Out = $out; Expected = 'EEXIST' },
        @{ At = 3; Store = "$base/missing"; Out = "$base/unused"; Expected = 'No Git snapshot' },
        @{ At = 2; Store = $store; Out = "$base/unused"; Expected = 'requires step/end' }
    )) {
        $errorLog = Join-Path $base 'error.log'
        $rejected = $false
        try { & $cli fork -Id $id -At $case.At -Store $case.Store -Out $case.Out 2> $errorLog }
        catch { $rejected = (Get-Content -LiteralPath $errorLog -Raw) -match $case.Expected }
        if (!$rejected -or (Test-Path "$base/unused")) { throw "Expected rejection: $($case.Expected)" }
    }
    Write-Output "PASS: $($view.count) events, fork at #3, $($child.inherited) inherited, Git files and source index verified"
} finally {
    Pop-Location
    $env:DSH_HOME = $original
    $env:DSH_REPLAY_STORE = $previousStore
    if ((Split-Path $base -Parent) -eq [IO.Path]::TrimEndingDirectorySeparator([IO.Path]::GetTempPath()) -and
        (Split-Path $base -Leaf) -match '^dsh-replay-test-[a-f0-9-]{36}$' -and
        (Resolve-Path -LiteralPath $base).Path -eq $base) {
        Remove-Item -LiteralPath $base -Recurse -Force
    }
}
