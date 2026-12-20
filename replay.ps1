#requires -Version 7.2
[CmdletBinding()]
param(
    [Parameter(Mandatory, Position=0)][ValidateSet('inspect','fork','recorder','replay','run')] [string]$Action,
    [string]$Id,
    [Alias('Event')][int]$At = -1,
    [int]$Turn = -1,
    [ValidateRange(1,2147483647)][int]$Count = 1,
    [ValidateRange(1,2147483647)][int]$MaxSteps = 1,
    [string]$Store,
    [string]$Out,
    [switch]$Text,
    [switch]$Account
)
$ErrorActionPreference = 'Stop'
function Get-ReplayPath([string]$Value) {
    $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Value)
}
$config = @{ action = $Action.ToLowerInvariant(); text = $Text.IsPresent }
if ($PSBoundParameters.ContainsKey('Count') -and $Action -ne 'replay') { throw '-Count only applies to replay' }
if ($PSBoundParameters.ContainsKey('MaxSteps') -and $Action -ne 'run') { throw '-MaxSteps only applies to run' }
if ($Action -eq 'replay') { $config.count = $Count }
if ($PSBoundParameters.ContainsKey('Turn')) {
    if ($Turn -lt 1 -or $Action -in 'inspect','recorder' -or $PSBoundParameters.ContainsKey('At')) { throw 'Invalid -Turn or conflicting -At' }
    $config.turn = $Turn
}
if ($Action -ne 'recorder') {
    if (!$Id) { throw 'Provide -Id' }
    $config.id = $Id
    if ($PSBoundParameters.ContainsKey('At')) {
        if ($At -lt 0) { throw 'Invalid -At' }
        $config.at = $At
    }
}
if ($Store) { $config.store = Get-ReplayPath $Store }
if ($Action -in 'fork','run','replay' -and $At -lt 0 -and $Turn -lt 1) { throw 'Provide -At or -Turn' }
if ($Action -notin 'inspect','replay') {
    if (!$Out -or !$Store) { throw 'Provide -Store and -Out' }
    if ($Action -in 'fork','run') {
        $config.out = Get-ReplayPath $Out
    } else { $config.root = (Get-Location).Path }
}
$entry = @{ id = 'dsh-rsi-replay-command'; name = (Join-Path $PSScriptRoot 'plugin.mjs').Replace('\','/'); config = $config }
$patch = @()
if ($Account) {
    if ($Action -notin 'recorder','run') { throw '-Account is for recorder and run' }
    $patch += @('credentials','authorization','deepseek-account') | ForEach-Object { @{id=$_;disabled=$false} }
    $patch += @{id='agent-default-model';config=@{provider='deepseek-account';model='deepseek-flash'}}
}
if ($Action -ne 'recorder') { $patch += @{id='headless-runner'; disabled=$true} }
$patch += @{ insert = @($entry) }
$json = ConvertTo-Json -InputObject $patch -Depth 8
if ($Action -eq 'recorder') {
    $target = Get-ReplayPath $Out
    $file = [IO.File]::Open($target, 'CreateNew', 'Write')
    try {
        $bytes = [Text.Encoding]::UTF8.GetBytes($json)
        $file.Write($bytes,0,$bytes.Length)
    } finally { $file.Dispose() }
    [pscustomobject]@{schemaVersion=1;action='recorder';patch=$target;store=$config.store;root=$config.root} | ConvertTo-Json -Compress
    return
}
$tmp = Join-Path ([IO.Path]::GetTempPath()) ("replay-kit-" + [guid]::NewGuid() + '.yml')
$priorCommand = $env:DSH_REPLAY_COMMAND
try {
    $env:DSH_REPLAY_COMMAND = '1'
    [IO.File]::WriteAllText($tmp, $json, [Text.UTF8Encoding]::new($false))
    $reply = dsh headless --patch $tmp replay-kit
    if ($LASTEXITCODE -ne 0) { throw "DSH exited with $LASTEXITCODE" }
    if ($Action -ne 'run') { $reply; return }
    $branch = $reply | ConvertFrom-Json -AsHashtable
    if ($branch.status -ne 'forked' -or $branch.cwd -ne $config.out) { throw 'Unexpected fork result' }
    $entry.config = @{ action='drive'; branch=$branch; maxSteps=$MaxSteps }
    [IO.File]::WriteAllText($tmp, (ConvertTo-Json -InputObject $patch -Depth 12), [Text.UTF8Encoding]::new($false))
    Push-Location -LiteralPath $branch.cwd
    try {
        dsh headless --patch $tmp replay-kit
        if ($LASTEXITCODE -ne 0) { throw "DSH branch failed: $($branch.id)" }
    } finally { Pop-Location }
} finally {
    $env:DSH_REPLAY_COMMAND = $priorCommand
    Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
}
