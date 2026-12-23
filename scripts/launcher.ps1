param([ValidateSet('open','close')][string]$Action = 'open')
$ErrorActionPreference = 'Stop'
$taskRoot = Split-Path -Parent $PSScriptRoot
$taskPort = if ($env:QUOTA_PORT) { [int]$env:QUOTA_PORT } else { 47831 }
$taskUrl = "http://127.0.0.1:$taskPort"
function Read-GuardState {
    try {
        $taskState = Invoke-RestMethod -Uri "$taskUrl/api/state" -TimeoutSec 2
        if ($taskState.service -ne 'quota-snooze') { throw 'This port is used by another program.' }
        return $taskState
    } catch [System.Net.WebException] { return $null }
}
try {
    $taskState = Read-GuardState
    if ($Action -eq 'close') {
        if (-not $taskState) { Write-Host 'Quota Snooze is already closed.'; exit 0 }
        $taskHeaders = @{ 'X-Quota-Token' = $taskState.token }
        Invoke-RestMethod -Uri "$taskUrl/api/shutdown" -Method Post -Headers $taskHeaders -ContentType 'application/json' -Body '{}' -TimeoutSec 60 | Out-Null
        Write-Host 'Quota Snooze shut down. Actions waiting on its hooks were released.'
        exit 0
    }
    $taskExpectedVersion = (Get-Content -Raw -LiteralPath (Join-Path $taskRoot 'package.json') | ConvertFrom-Json).version
    $taskRestore = @{}
    if ($taskState -and $taskState.version -ne $taskExpectedVersion) {
        $taskClaudeState = Invoke-RestMethod -Uri "$taskUrl/api/state?provider=claude" -TimeoutSec 3
        $taskHeaders = @{ 'X-Quota-Token' = $taskState.token }
        if ([version]$taskState.version -ge [version]'0.2.4') {
            Invoke-RestMethod -Uri "$taskUrl/api/restart" -Method Post -Headers $taskHeaders -ContentType 'application/json' -Body '{}' -TimeoutSec 30 | Out-Null
        } else {
            # Older daemons only implement shutdown, which releases hook waits.
            # Never silently use that upgrade path while work is held.
            if ($taskState.paused.Count -or $taskClaudeState.paused.Count) { throw 'Update pending: finish or cancel held tasks before reopening Quota Snooze.' }
            $taskRestore.codex = $taskState.enabled
            $taskRestore.claude = $taskClaudeState.enabled
            Invoke-RestMethod -Uri "$taskUrl/api/shutdown" -Method Post -Headers $taskHeaders -ContentType 'application/json' -Body '{}' -TimeoutSec 60 | Out-Null
        }
        for ($taskAttempt = 0; $taskAttempt -lt 120; $taskAttempt++) {
            Start-Sleep -Milliseconds 250
            $taskState = Read-GuardState
            if (-not $taskState) { break }
        }
        if ($taskState) { throw 'The previous Quota Snooze process did not close. The update was not started.' }
    }
    if (-not $taskState) {
        $taskNode = Get-Command node.exe -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Source
        if (-not $taskNode) {
            $taskRuntimeRoot = Join-Path $env:LOCALAPPDATA 'OpenAI\Codex\runtimes\cua_node'
            $taskNode = Get-ChildItem -LiteralPath $taskRuntimeRoot -Filter node.exe -Recurse -File -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1 -ExpandProperty FullName
        }
        if (-not $taskNode) { throw 'Node.js 22 or later is required. Open Codex Desktop or install Node.js.' }
        $taskNodeMajor = [int]((& $taskNode --version).TrimStart('v').Split('.')[0])
        if ($taskNodeMajor -lt 22) { throw 'Node.js 22 or later is required.' }
        $taskData = Join-Path $taskRoot 'data'
        New-Item -ItemType Directory -Path $taskData -Force | Out-Null
        $taskServer = Join-Path $taskRoot 'src\server.mjs'
        Start-Process -FilePath $taskNode -ArgumentList ('"' + $taskServer + '"') -WorkingDirectory $taskRoot -WindowStyle Hidden -RedirectStandardOutput (Join-Path $taskData 'server.log') -RedirectStandardError (Join-Path $taskData 'error.log') | Out-Null
        for ($taskAttempt = 0; $taskAttempt -lt 40; $taskAttempt++) {
            Start-Sleep -Milliseconds 250
            $taskState = Read-GuardState
            if ($taskState) { break }
        }
        if (-not $taskState) { throw "Startup failed. See $taskData\error.log" }
    }
    foreach ($taskProvider in $taskRestore.Keys) {
        if ($taskRestore[$taskProvider]) {
            Invoke-RestMethod -Uri "$taskUrl/api/start?provider=$taskProvider" -Method Post -Headers @{ 'X-Quota-Token' = $taskState.token } -ContentType 'application/json' -Body '{}' -TimeoutSec 30 | Out-Null
        }
    }
    Start-Process $taskUrl
} catch {
    Write-Host $_.Exception.Message -ForegroundColor Red
    exit 1
}
