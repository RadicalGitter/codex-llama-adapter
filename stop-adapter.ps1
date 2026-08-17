# Clean, positively-identified shutdown for codex-llama-adapter.
#
# Never kills anything it has not positively identified as this adapter.
# Refuses to act on ambiguity rather than guessing.

param(
    [int]$Port = 7333
)

$ErrorActionPreference = 'Stop'

Write-Host ''
Write-Host "[stop] Looking for codex-llama-adapter on 127.0.0.1:$Port"

# --- 1. Ask the adapter to identify itself ---------------------------------
$healthPid = $null
try {
    $resp = Invoke-WebRequest -Uri "http://127.0.0.1:$Port/health" -TimeoutSec 3 -UseBasicParsing
    $json = $resp.Content | ConvertFrom-Json
    if ($json.adapter -eq 'codex-llama-adapter') {
        $healthPid = [int]$json.pid
        Write-Host "[stop] /health identifies: $($json.adapter), pid $healthPid, listening $($json.listen)"
    }
    else {
        Write-Host "[stop] REFUSING: something else is serving port $Port (adapter='$($json.adapter)')."
        exit 1
    }
}
catch {
    Write-Host "[stop] No adapter answered /health on port $Port."
}

# --- 2. Find who actually owns the listening socket -------------------------
$conns = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
if (-not $conns) {
    if ($null -eq $healthPid) {
        Write-Host "[stop] Nothing is listening on 127.0.0.1:$Port. Nothing to do."
        exit 0
    }
}

$ownerPids = @()
if ($conns) { $ownerPids = @($conns.OwningProcess | Sort-Object -Unique) }

if ($null -eq $healthPid) {
    Write-Host "[stop] REFUSING: port $Port is held by PID(s) $($ownerPids -join ', ') but nothing identified"
    Write-Host "[stop] itself as codex-llama-adapter. Inspect it manually before stopping it."
    foreach ($procId in $ownerPids) {
        $p = Get-CimInstance Win32_Process -Filter "ProcessId = $procId" -ErrorAction SilentlyContinue
        if ($p) { Write-Host "[stop]   PID $($p.ProcessId)  $($p.Name)  $($p.CommandLine)" }
    }
    exit 1
}

if ($ownerPids.Count -gt 0 -and $ownerPids -notcontains $healthPid) {
    Write-Host "[stop] REFUSING: /health reported pid $healthPid but the socket is owned by"
    Write-Host "[stop] PID(s) $($ownerPids -join ', '). Refusing to act on a mismatch."
    exit 1
}

# --- 3. Show the exact process before touching it ---------------------------
$proc = Get-CimInstance Win32_Process -Filter "ProcessId = $healthPid" -ErrorAction SilentlyContinue
if (-not $proc) {
    Write-Host "[stop] PID $healthPid no longer exists. Nothing to do."
    exit 0
}

Write-Host ''
Write-Host "[stop] PID          : $($proc.ProcessId)"
Write-Host "[stop] Name         : $($proc.Name)"
Write-Host "[stop] CommandLine  : $($proc.CommandLine)"
Write-Host ''

# --- 4. Stop it -------------------------------------------------------------
Stop-Process -Id $proc.ProcessId -ErrorAction Stop
Start-Sleep -Milliseconds 400

$still = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
if ($still) {
    Write-Host "[stop] WARNING: port $Port is still held. Check manually."
    exit 1
}

Write-Host "[stop] Stopped PID $($proc.ProcessId). Port $Port is free."
Write-Host "[stop] llama-server on 7332 was not touched."
exit 0
