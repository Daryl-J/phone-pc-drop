#Requires -Version 5.1
param(
    [switch]$StopDaemon
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$DesktopDir = [Environment]::GetFolderPath("Desktop")
$StartupDir = [Environment]::GetFolderPath("Startup")
$DropDir = Join-Path $DesktopDir "手机直传"

$DesktopShortcutPath = Join-Path $DesktopDir "桌面直传.lnk"
$StartupShortcutPath = Join-Path $StartupDir "DesktopDropTray.lnk"

if (Test-Path -LiteralPath $DesktopShortcutPath) {
    Remove-Item -LiteralPath $DesktopShortcutPath -Force
    Write-Output "已删除桌面快捷方式：$DesktopShortcutPath"
} else {
    Write-Output "未发现桌面快捷方式：$DesktopShortcutPath"
}

if (Test-Path -LiteralPath $StartupShortcutPath) {
    Remove-Item -LiteralPath $StartupShortcutPath -Force
    Write-Output "已删除开机自启项：$StartupShortcutPath"
} else {
    Write-Output "未发现开机自启项：$StartupShortcutPath"
}

if ($StopDaemon) {
    $projectRoot = Split-Path -Parent $PSScriptRoot
    $trayMatch = Join-Path $PSScriptRoot "tray-host.ps1"
    $mainMatch = Join-Path $projectRoot "desktop\main.js"
    $procs = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
        $_.CommandLine -and (
            $_.CommandLine.IndexOf($trayMatch, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 -or
            $_.CommandLine.IndexOf($mainMatch, [System.StringComparison]::OrdinalIgnoreCase) -ge 0
        )
    }
    foreach ($p in $procs) {
        try {
            Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
            Write-Output "已停止后台进程 PID=$($p.ProcessId)"
        } catch {}
    }
}

Write-Output "用户已接收的实体文件目录已完整保留：$DropDir"
