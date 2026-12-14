#Requires -Version 5.1
Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$ProjectRoot = Split-Path -Parent $PSScriptRoot
$MainJsPath = Join-Path $ProjectRoot "desktop\main.js"
$OpenAppScript = Join-Path $PSScriptRoot "open-app.ps1"
$EnvLocalPath = Join-Path $ProjectRoot ".env.local"

function Read-DotEnvMap {
    param([string]$Path)
    $map = @{}
    if (-not (Test-Path -LiteralPath $Path)) {
        return $map
    }
    foreach ($line in [System.IO.File]::ReadAllLines($Path, [System.Text.Encoding]::UTF8)) {
        $trimmed = $line.Trim()
        if (-not $trimmed -or $trimmed.StartsWith("#")) { continue }
        if ($trimmed.StartsWith("export ")) {
            $trimmed = $trimmed.Substring(7).TrimStart()
        }
        $eq = $trimmed.IndexOf("=")
        if ($eq -le 0) { continue }
        $key = $trimmed.Substring(0, $eq).Trim()
        $val = $trimmed.Substring($eq + 1).Trim()
        if ($val.Length -ge 2 -and (($val.StartsWith('"') -and $val.EndsWith('"')) -or ($val.StartsWith("'") -and $val.EndsWith("'")))) {
            $val = $val.Substring(1, $val.Length - 2)
        }
        $map[$key] = $val
    }
    return $map
}

$envMap = Read-DotEnvMap -Path $EnvLocalPath

$Port = 43821
if ($envMap.ContainsKey("DESKTOP_PORT") -and ($envMap["DESKTOP_PORT"] -as [int]) -gt 0) {
    $Port = [int]$envMap["DESKTOP_PORT"]
}

$LocalDataDir = Join-Path $env:LOCALAPPDATA "DesktopDrop"
if ($envMap.ContainsKey("DESKTOP_DATA_DIR") -and -not [string]::IsNullOrWhiteSpace($envMap["DESKTOP_DATA_DIR"])) {
    $LocalDataDir = $envMap["DESKTOP_DATA_DIR"].Trim()
}

$DesktopDir = [Environment]::GetFolderPath("Desktop")
$DropDir = Join-Path $DesktopDir "手机直传"
if ($envMap.ContainsKey("DESKTOP_DROP_DIR") -and -not [string]::IsNullOrWhiteSpace($envMap["DESKTOP_DROP_DIR"])) {
    $DropDir = $envMap["DESKTOP_DROP_DIR"].Trim()
}

$LogsDir = Join-Path $LocalDataDir "logs"
$LogFile = Join-Path $LogsDir "daemon.log"
$IconPath = Join-Path $LocalDataDir "app.ico"
$HealthUrl = "http://127.0.0.1:$Port/api/local/health"
$SyncNowUrl = "http://127.0.0.1:$Port/api/local/sync-now"

$createdNew = $false
$mutex = New-Object System.Threading.Mutex($true, "Local\DesktopDropTrayHost", [ref]$createdNew)
if (-not $createdNew) {
    $mutex.Dispose()
    exit 0
}

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()

if (-not ("DesktopDrop.ProcessLogPump" -as [type])) {
    Add-Type -Language CSharp -TypeDefinition @"
using System;
using System.Diagnostics;
using System.IO;
using System.Text;

namespace DesktopDrop {
    public sealed class ProcessLogPump : IDisposable {
        private readonly object _gate = new object();
        private StreamWriter _writer;

        public ProcessLogPump(string logFilePath) {
            string dir = Path.GetDirectoryName(logFilePath);
            if (!string.IsNullOrEmpty(dir)) {
                Directory.CreateDirectory(dir);
            }
            if (File.Exists(logFilePath) && new FileInfo(logFilePath).Length > 5L * 1024L * 1024L) {
                string backupPath = logFilePath + ".1";
                if (File.Exists(backupPath)) {
                    File.Delete(backupPath);
                }
                File.Move(logFilePath, backupPath);
            }
            _writer = new StreamWriter(logFilePath, true, new UTF8Encoding(false));
            _writer.AutoFlush = true;
        }

        public void Attach(Process process) {
            process.OutputDataReceived += OnOutput;
            process.ErrorDataReceived += OnError;
        }

        public void WriteLine(string tag, string message) {
            if (message == null) return;
            lock (_gate) {
                if (_writer == null) return;
                _writer.WriteLine(string.Format("[{0:yyyy-MM-dd HH:mm:ss}] [{1}] {2}", DateTime.Now, tag, message));
            }
        }

        private void OnOutput(object sender, DataReceivedEventArgs e) {
            if (e.Data != null) WriteLine("OUT", e.Data);
        }

        private void OnError(object sender, DataReceivedEventArgs e) {
            if (e.Data != null) WriteLine("ERR", e.Data);
        }

        public void Dispose() {
            lock (_gate) {
                if (_writer != null) {
                    _writer.Dispose();
                    _writer = null;
                }
            }
        }
    }
}
"@
}

function Find-NodeExe {
    $cmd = Get-Command "node.exe" -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source -and (Test-Path -LiteralPath $cmd.Source)) {
        return $cmd.Source
    }
    $candidates = @(
        "E:\Node.js\node.exe",
        (Join-Path $env:ProgramFiles "nodejs\node.exe"),
        (Join-Path ${env:ProgramFiles(x86)} "nodejs\node.exe")
    )
    foreach ($candidate in $candidates) {
        if ($candidate -and (Test-Path -LiteralPath $candidate)) {
            return $candidate
        }
    }
    throw "未找到 node.exe，请先安装 Node.js 22+。"
}

function Test-DaemonHealth {
    param([int]$TimeoutMs = 1500)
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

function Start-HiddenPowerShellScript {
    param([string]$ScriptPath)
    $psExe = Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe"
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $psExe
    $psi.Arguments = "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$ScriptPath`""
    $psi.WorkingDirectory = $ProjectRoot
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    [System.Diagnostics.Process]::Start($psi) | Out-Null
}

function Stop-NodeChildProcess {
    param([System.Diagnostics.Process]$Process)
    if ($null -eq $Process) { return }
    try {
        if ($Process.HasExited) { return }
    } catch {
        return
    }
    try {
        $tkPsi = New-Object System.Diagnostics.ProcessStartInfo
        $tkPsi.FileName = "taskkill.exe"
        $tkPsi.Arguments = "/PID $($Process.Id) /T /F"
        $tkPsi.UseShellExecute = $false
        $tkPsi.CreateNoWindow = $true
        $tk = [System.Diagnostics.Process]::Start($tkPsi)
        if ($null -ne $tk) {
            $tk.WaitForExit(3000) | Out-Null
        }
    } catch {
        # Fallback to Process.Kill below
    }
    try {
        if (-not $Process.HasExited) {
            $Process.Kill()
        }
        $Process.WaitForExit(2000) | Out-Null
    } catch {
        # Ignore already-exited process errors
    }
}

$null = New-Item -ItemType Directory -Force -Path $LocalDataDir, $LogsDir, $DropDir

$script:logPump = New-Object DesktopDrop.ProcessLogPump($LogFile)
$script:nodeExe = Find-NodeExe
$script:nodeProcess = $null
$script:ownsNodeProcess = $false
$script:isExiting = $false
$script:restartTimestamps = New-Object System.Collections.Generic.List[datetime]

function Get-ActiveWindowsProxyUrl {
    try {
        $reg = Get-ItemProperty -LiteralPath "HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings" -ErrorAction SilentlyContinue
        if (-not $reg -or [int]$reg.ProxyEnable -ne 1 -or [string]::IsNullOrWhiteSpace([string]$reg.ProxyServer)) {
            return $null
        }
        $raw = ([string]$reg.ProxyServer).Trim()
        $hostPort = $null
        if ($raw -match "(?:^|;)https=([^;]+)") {
            $hostPort = $Matches[1].Trim()
        } elseif ($raw -match "(?:^|;)http=([^;]+)") {
            $hostPort = $Matches[1].Trim()
        } elseif (-not $raw.Contains("=")) {
            $hostPort = $raw
        }
        if (-not $hostPort) { return $null }
        if ($hostPort -match "^https?://") {
            $uri = [Uri]$hostPort
            $proxyHost = $uri.Host
            $proxyPort = $uri.Port
            $proxyUrl = $uri.AbsoluteUri.TrimEnd("/")
        } else {
            $parts = $hostPort.Split(":")
            if ($parts.Length -ne 2) { return $null }
            $proxyHost = $parts[0].Trim()
            $proxyPort = 0
            if (-not [int]::TryParse($parts[1].Trim(), [ref]$proxyPort) -or $proxyPort -le 0) { return $null }
            $proxyUrl = "http://${proxyHost}:${proxyPort}"
        }
        $tcp = New-Object System.Net.Sockets.TcpClient
        try {
            $ar = $tcp.BeginConnect($proxyHost, $proxyPort, $null, $null)
            if (-not $ar.AsyncWaitHandle.WaitOne(150, $false)) { return $null }
            $tcp.EndConnect($ar)
            return $proxyUrl
        } finally {
            $tcp.Dispose()
        }
    } catch {
        return $null
    }
}

function Start-NodeDaemon {
    if (Test-DaemonHealth -TimeoutMs 1000) {
        $script:ownsNodeProcess = $false
        $script:logPump.WriteLine("HOST", "Detected running daemon on 127.0.0.1:$Port; attaching tray only.")
        return
    }

    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $script:nodeExe
    $psi.Arguments = "`"$MainJsPath`""
    $psi.WorkingDirectory = $ProjectRoot
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
    $psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8

    $existingProxy = $psi.EnvironmentVariables["HTTPS_PROXY"]
    if ([string]::IsNullOrWhiteSpace($existingProxy)) {
        $existingProxy = $psi.EnvironmentVariables["HTTP_PROXY"]
    }
    if ([string]::IsNullOrWhiteSpace($existingProxy)) {
        $winProxy = Get-ActiveWindowsProxyUrl
        if ($winProxy) {
            $psi.EnvironmentVariables["HTTP_PROXY"] = $winProxy
            $psi.EnvironmentVariables["HTTPS_PROXY"] = $winProxy
            $psi.EnvironmentVariables["NODE_USE_ENV_PROXY"] = "1"
            $psi.EnvironmentVariables["NO_PROXY"] = "127.0.0.1,localhost,::1"
            $script:logPump.WriteLine("HOST", "Detected active Windows proxy ($winProxy) for Node cloud sync; domestic enricher continues direct.")
        }
    } else {
        if (-not $psi.EnvironmentVariables.ContainsKey("NODE_USE_ENV_PROXY")) {
            $psi.EnvironmentVariables["NODE_USE_ENV_PROXY"] = "1"
        }
        if (-not $psi.EnvironmentVariables.ContainsKey("NO_PROXY")) {
            $psi.EnvironmentVariables["NO_PROXY"] = "127.0.0.1,localhost,::1"
        }
    }

    $proc = New-Object System.Diagnostics.Process
    $proc.StartInfo = $psi
    $script:logPump.Attach($proc)
    $null = $proc.Start()
    $proc.BeginOutputReadLine()
    $proc.BeginErrorReadLine()

    $script:nodeProcess = $proc
    $script:ownsNodeProcess = $true
    $script:logPump.WriteLine("HOST", "Started node daemon PID=$($proc.Id).")
}

$notifyIcon = $null
$contextMenu = $null
$watchdogTimer = $null
$trayIconHandle = $null

try {
    Start-NodeDaemon

    if (Test-Path -LiteralPath $IconPath) {
        try {
            $trayIconHandle = New-Object System.Drawing.Icon($IconPath)
        } catch {
            $trayIconHandle = $null
        }
    }
    if ($null -eq $trayIconHandle) {
        $trayIconHandle = [System.Drawing.SystemIcons]::Application
    }

    $contextMenu = New-Object System.Windows.Forms.ContextMenuStrip
    $menuOpen = New-Object System.Windows.Forms.ToolStripMenuItem("打开桌面直传")
    $menuSync = New-Object System.Windows.Forms.ToolStripMenuItem("立即同步")
    $menuFolder = New-Object System.Windows.Forms.ToolStripMenuItem("打开桌面文件目录")
    $menuLog = New-Object System.Windows.Forms.ToolStripMenuItem("查看运行日志")
    $menuSep = New-Object System.Windows.Forms.ToolStripSeparator
    $menuExit = New-Object System.Windows.Forms.ToolStripMenuItem("退出")

    $menuOpen.add_Click({
        Start-HiddenPowerShellScript -ScriptPath $OpenAppScript
    })

    $menuSync.add_Click({
        try {
            $wc = New-Object System.Net.WebClient
            $wc.Proxy = $null
            $wc.Encoding = [System.Text.Encoding]::UTF8
            $wc.Headers.Add("Content-Type", "application/json")
            $wc.add_UploadStringCompleted({
                param($sender, $evt)
                try {
                    if ($null -ne $evt.Error -and -not $script:isExiting) {
                        $notifyIcon.ShowBalloonTip(2500, "桌面直传", "立即同步请求失败，请检查服务日志。", [System.Windows.Forms.ToolTipIcon]::Warning)
                    }
                } finally {
                    $sender.Dispose()
                }
            })
            $wc.UploadStringAsync([Uri]$SyncNowUrl, "POST", "{}")
        } catch {
            $notifyIcon.ShowBalloonTip(2500, "桌面直传", "无法连接本地服务，请查看日志。", [System.Windows.Forms.ToolTipIcon]::Warning)
        }
    })

    $menuFolder.add_Click({
        $null = New-Item -ItemType Directory -Force -Path $DropDir
        Start-Process -FilePath "explorer.exe" -ArgumentList "`"$DropDir`""
    })

    $menuLog.add_Click({
        if (-not (Test-Path -LiteralPath $LogFile)) {
            $script:logPump.WriteLine("HOST", "Log opened by user.")
        }
        Start-Process -FilePath "notepad.exe" -ArgumentList "`"$LogFile`""
    })

    $menuExit.add_Click({
        $script:isExiting = $true
        if ($null -ne $watchdogTimer) {
            $watchdogTimer.Stop()
        }
        if ($script:ownsNodeProcess -and $null -ne $script:nodeProcess) {
            $script:logPump.WriteLine("HOST", "Stopping node daemon from tray exit.")
            Stop-NodeChildProcess -Process $script:nodeProcess
        }
        $notifyIcon.Visible = $false
        [System.Windows.Forms.Application]::ExitThread()
    })

    $null = $contextMenu.Items.AddRange(@($menuOpen, $menuSync, $menuFolder, $menuLog, $menuSep, $menuExit))

    $notifyIcon = New-Object System.Windows.Forms.NotifyIcon
    $notifyIcon.Icon = $trayIconHandle
    $notifyIcon.Text = "桌面直传 — 运行中"
    $notifyIcon.ContextMenuStrip = $contextMenu
    $notifyIcon.Visible = $true

    $notifyIcon.add_MouseDoubleClick({
        param($sender, $evt)
        if ($evt.Button -eq [System.Windows.Forms.MouseButtons]::Left) {
            Start-HiddenPowerShellScript -ScriptPath $OpenAppScript
        }
    })

    $watchdogTimer = New-Object System.Windows.Forms.Timer
    $watchdogTimer.Interval = 3000
    $watchdogTimer.add_Tick({
        if ($script:isExiting) { return }
        if (-not $script:ownsNodeProcess -or $null -eq $script:nodeProcess) { return }
        if (-not $script:nodeProcess.HasExited) { return }

        $exitCode = $script:nodeProcess.ExitCode
        $script:logPump.WriteLine("HOST", "Node daemon exited with code $exitCode.")

        if (Test-DaemonHealth -TimeoutMs 800) {
            $script:ownsNodeProcess = $false
            $script:logPump.WriteLine("HOST", "Port $Port is already served by another instance; keeping tray active.")
            return
        }

        $cutoff = (Get-Date).AddSeconds(-60)
        for ($i = $script:restartTimestamps.Count - 1; $i -ge 0; $i--) {
            if ($script:restartTimestamps[$i] -lt $cutoff) {
                $script:restartTimestamps.RemoveAt($i)
            }
        }

        if ($script:restartTimestamps.Count -ge 5) {
            $watchdogTimer.Stop()
            $script:ownsNodeProcess = $false
            $notifyIcon.ShowBalloonTip(4000, "桌面直传", "后台服务多次异常退出，请右键「查看运行日志」。", [System.Windows.Forms.ToolTipIcon]::Error)
            return
        }

        $script:restartTimestamps.Add((Get-Date))
        Start-NodeDaemon
    })
    $watchdogTimer.Start()

    $appContext = New-Object System.Windows.Forms.ApplicationContext
    [System.Windows.Forms.Application]::Run($appContext)
} finally {
    $script:isExiting = $true
    if ($null -ne $watchdogTimer) {
        $watchdogTimer.Stop()
        $watchdogTimer.Dispose()
    }
    if ($script:ownsNodeProcess -and $null -ne $script:nodeProcess) {
        Stop-NodeChildProcess -Process $script:nodeProcess
        $script:nodeProcess.Dispose()
    }
    if ($null -ne $notifyIcon) {
        $notifyIcon.Visible = $false
        $notifyIcon.Dispose()
    }
    if ($null -ne $contextMenu) {
        $contextMenu.Dispose()
    }
    if ($null -ne $trayIconHandle -and $trayIconHandle -ne [System.Drawing.SystemIcons]::Application) {
        $trayIconHandle.Dispose()
    }
    if ($null -ne $script:logPump) {
        $script:logPump.Dispose()
    }
    if ($createdNew) {
        try { $mutex.ReleaseMutex() } catch {}
    }
    $mutex.Dispose()
}
