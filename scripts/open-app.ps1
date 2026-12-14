#Requires -Version 5.1
Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$ProjectRoot = Split-Path -Parent $PSScriptRoot
$TrayScript = Join-Path $PSScriptRoot "tray-host.ps1"
$EnvLocalPath = Join-Path $ProjectRoot ".env.local"

function Get-ConfiguredPort {
    $port = 43821
    if (Test-Path -LiteralPath $EnvLocalPath) {
        foreach ($line in [System.IO.File]::ReadAllLines($EnvLocalPath, [System.Text.Encoding]::UTF8)) {
            $trimmed = $line.Trim()
            if (-not $trimmed -or $trimmed.StartsWith("#")) { continue }
            if ($trimmed.StartsWith("export ")) { $trimmed = $trimmed.Substring(7).TrimStart() }
            $eq = $trimmed.IndexOf("=")
            if ($eq -le 0) { continue }
            $key = $trimmed.Substring(0, $eq).Trim()
            if ($key -eq "DESKTOP_PORT") {
                $val = $trimmed.Substring($eq + 1).Trim().Trim('"').Trim("'")
                if (($val -as [int]) -gt 0) {
                    $port = [int]$val
                }
            }
        }
    }
    return $port
}

function Test-LocalHealth {
    param(
        [string]$HealthUrl,
        [int]$TimeoutMs = 1500
    )
    try {
        $req = [System.Net.HttpWebRequest]::Create($HealthUrl)
        $req.Method = "GET"
        $req.Timeout = $TimeoutMs
        $req.ReadWriteTimeout = $TimeoutMs
        $req.Proxy = $null
        $resp = $req.GetResponse()
        try {
            return ([int]$resp.StatusCode -eq 200)
        } finally {
            $resp.Close()
        }
    } catch {
        return $false
    }
}

function Find-EdgeExe {
    $cmd = Get-Command "msedge.exe" -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source -and (Test-Path -LiteralPath $cmd.Source)) {
        return $cmd.Source
    }

    $candidates = @(
        (Join-Path ${env:ProgramFiles(x86)} "Microsoft\Edge\Application\msedge.exe"),
        (Join-Path $env:ProgramFiles "Microsoft\Edge\Application\msedge.exe"),
        (Join-Path $env:LOCALAPPDATA "Microsoft\Edge\Application\msedge.exe")
    )
    foreach ($candidate in $candidates) {
        if ($candidate -and (Test-Path -LiteralPath $candidate)) {
            return $candidate
        }
    }

    foreach ($regPath in @(
        "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\msedge.exe",
        "HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\msedge.exe"
    )) {
        try {
            $item = Get-ItemProperty -LiteralPath $regPath -ErrorAction SilentlyContinue
            if ($item -and $item.'(default)' -and (Test-Path -LiteralPath $item.'(default)')) {
                return $item.'(default)'
            }
        } catch {}
    }

    return $null
}

$port = Get-ConfiguredPort
$baseUrl = "http://127.0.0.1:$port"
$healthUrl = "$baseUrl/api/local/health"

if (-not (Test-LocalHealth -HealthUrl $healthUrl -TimeoutMs 1500)) {
    $psExe = Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe"
    Start-Process -FilePath $psExe `
        -ArgumentList "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$TrayScript`"" `
        -WorkingDirectory $ProjectRoot `
        -WindowStyle Hidden | Out-Null

    $deadline = (Get-Date).AddMilliseconds(6000)
    $ready = $false
    while ((Get-Date) -lt $deadline) {
        Start-Sleep -Milliseconds 200
        if (Test-LocalHealth -HealthUrl $healthUrl -TimeoutMs 1000) {
            $ready = $true
            break
        }
    }

    if (-not $ready) {
        Add-Type -AssemblyName System.Windows.Forms
        $logPath = Join-Path $env:LOCALAPPDATA "DesktopDrop\logs\daemon.log"
        [System.Windows.Forms.MessageBox]::Show(
            "桌面直传本地服务启动超时，请检查运行日志：`n$logPath",
            "桌面直传",
            [System.Windows.Forms.MessageBoxButtons]::OK,
            [System.Windows.Forms.MessageBoxIcon]::Warning
        ) | Out-Null
        exit 1
    }
}

$edgeProfileDir = Join-Path $env:LOCALAPPDATA "DesktopDrop\edge-profile"
$null = New-Item -ItemType Directory -Force -Path $edgeProfileDir

$edgeExe = Find-EdgeExe
if ($edgeExe) {
    $edgeArgs = "--app=$baseUrl --user-data-dir=`"$edgeProfileDir`" --window-size=1160,780"
    Start-Process -FilePath $edgeExe -ArgumentList $edgeArgs | Out-Null
} else {
    Start-Process -FilePath $baseUrl | Out-Null
}
