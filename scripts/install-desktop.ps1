#Requires -Version 5.1
Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$ProjectRoot = Split-Path -Parent $PSScriptRoot
$OpenAppScript = Join-Path $PSScriptRoot "open-app.ps1"
$TrayHostScript = Join-Path $PSScriptRoot "tray-host.ps1"

$LocalDataDir = Join-Path $env:LOCALAPPDATA "DesktopDrop"
$LogsDir = Join-Path $LocalDataDir "logs"
$IconPath = Join-Path $LocalDataDir "app.ico"

$DesktopDir = [Environment]::GetFolderPath("Desktop")
$StartupDir = [Environment]::GetFolderPath("Startup")
$DropDir = Join-Path $DesktopDir "手机直传"
$VideosDir = Join-Path $DropDir "视频"
$ImagesDir = Join-Path $DropDir "图片"

$DesktopShortcutPath = Join-Path $DesktopDir "桌面直传.lnk"
$StartupShortcutPath = Join-Path $StartupDir "DesktopDropTray.lnk"

Add-Type -AssemblyName System.Drawing

function New-RoundedRectPath {
    param(
        [float]$X,
        [float]$Y,
        [float]$Width,
        [float]$Height,
        [float]$Radius
    )
    $path = New-Object System.Drawing.Drawing2D.GraphicsPath
    $d = $Radius * 2.0
    $path.AddArc($X, $Y, $d, $d, 180, 90)
    $path.AddArc($X + $Width - $d, $Y, $d, $d, 270, 90)
    $path.AddArc($X + $Width - $d, $Y + $Height - $d, $d, $d, 0, 90)
    $path.AddArc($X, $Y + $Height - $d, $d, $d, 90, 90)
    $path.CloseFigure()
    return $path
}

function Render-AppBitmap {
    param([int]$Size)
    $bmp = New-Object System.Drawing.Bitmap($Size, $Size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    try {
        $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
        $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
        $g.Clear([System.Drawing.Color]::Transparent)

        $s = [float]$Size
        $pad = $s * 0.04
        $outerSize = $s - ($pad * 2.0)
        $outerRadius = $s * 0.22

        # Outer warm-white squircle (#F9F7F4)
        $outerPath = New-RoundedRectPath -X $pad -Y $pad -Width $outerSize -Height $outerSize -Radius $outerRadius
        $outerBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 249, 247, 244))
        $outerBorder = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(255, 224, 218, 207), [Math]::Max(1.0, $s * 0.02))
        try {
            $g.FillPath($outerBrush, $outerPath)
            $g.DrawPath($outerBorder, $outerPath)
        } finally {
            $outerBrush.Dispose()
            $outerBorder.Dispose()
            $outerPath.Dispose()
        }

        # Inner white card (#FFFFFF) with hairline border (#E6E1D8)
        $cardPad = $s * 0.14
        $cardSize = $s - ($cardPad * 2.0)
        $cardRadius = $s * 0.15
        $cardPath = New-RoundedRectPath -X $cardPad -Y $cardPad -Width $cardSize -Height $cardSize -Radius $cardRadius
        $cardBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::White)
        $cardPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(255, 230, 225, 216), [Math]::Max(1.0, $s * 0.02))
        try {
            $g.FillPath($cardBrush, $cardPath)
            $g.DrawPath($cardPen, $cardPath)
        } finally {
            $cardBrush.Dispose()
            $cardPen.Dispose()
            $cardPath.Dispose()
        }

        # Bottom tray U-bracket (#1C1B18)
        $trayStroke = [Math]::Max(2.0, $s * 0.075)
        $trayPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(255, 28, 27, 24), $trayStroke)
        $trayPen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
        $trayPen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
        $trayPen.LineJoin = [System.Drawing.Drawing2D.LineJoin]::Round
        try {
            $leftX = $s * 0.30
            $rightX = $s * 0.70
            $topTrayY = $s * 0.58
            $botTrayY = $s * 0.72
            $trayPath = New-Object System.Drawing.Drawing2D.GraphicsPath
            $trayPath.AddLine($leftX, $topTrayY, $leftX, $botTrayY)
            $trayPath.AddLine($leftX, $botTrayY, $rightX, $botTrayY)
            $trayPath.AddLine($rightX, $botTrayY, $rightX, $topTrayY)
            $g.DrawPath($trayPen, $trayPath)
            $trayPath.Dispose()
        } finally {
            $trayPen.Dispose()
        }

        # Downward drop arrow (#2563EB) into the tray
        $arrowStroke = [Math]::Max(2.2, $s * 0.085)
        $arrowPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(255, 37, 99, 235), $arrowStroke)
        $arrowPen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
        $arrowPen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
        $arrowPen.LineJoin = [System.Drawing.Drawing2D.LineJoin]::Round
        try {
            $cx = $s * 0.50
            $shaftTop = $s * 0.27
            $shaftTip = $s * 0.58
            $headWing = $s * 0.13
            $headTop = $s * 0.45
            $g.DrawLine($arrowPen, $cx, $shaftTop, $cx, $shaftTip)
            $headPath = New-Object System.Drawing.Drawing2D.GraphicsPath
            $headPath.AddLine($cx - $headWing, $headTop, $cx, $shaftTip)
            $headPath.AddLine($cx, $shaftTip, $cx + $headWing, $headTop)
            $g.DrawPath($arrowPen, $headPath)
            $headPath.Dispose()
        } finally {
            $arrowPen.Dispose()
        }
    } finally {
        $g.Dispose()
    }
    return $bmp
}

function Convert-BitmapToPngBytes {
    param([System.Drawing.Bitmap]$Bitmap)
    $ms = New-Object System.IO.MemoryStream
    try {
        $Bitmap.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
        return ,$ms.ToArray()
    } finally {
        $ms.Dispose()
    }
}

function Write-AppIconFile {
    param([string]$OutPath)
    $sizes = @(16, 32, 48, 64, 256)
    $images = New-Object System.Collections.Generic.List[object]

    foreach ($sz in $sizes) {
        $bmp = Render-AppBitmap -Size $sz
        try {
            $png = Convert-BitmapToPngBytes -Bitmap $bmp
            $images.Add([PSCustomObject]@{ Size = $sz; Bytes = $png })
        } finally {
            $bmp.Dispose()
        }
    }

    $fs = [System.IO.File]::Open($OutPath, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write)
    $bw = New-Object System.IO.BinaryWriter($fs)
    try {
        # ICONDIR header
        $bw.Write([uint16]0)
        $bw.Write([uint16]1)
        $bw.Write([uint16]$images.Count)

        $offset = 6 + (16 * $images.Count)
        foreach ($entry in $images) {
            [byte[]]$data = $entry.Bytes
            $dimByte = if ($entry.Size -ge 256) { [byte]0 } else { [byte]$entry.Size }
            $bw.Write($dimByte)
            $bw.Write($dimByte)
            $bw.Write([byte]0)
            $bw.Write([byte]0)
            $bw.Write([uint16]1)
            $bw.Write([uint16]32)
            $bw.Write([uint32]$data.Length)
            $bw.Write([uint32]$offset)
            $offset += $data.Length
        }

        foreach ($entry in $images) {
            [byte[]]$data = $entry.Bytes
            $bw.Write($data, 0, $data.Length)
        }
        $bw.Flush()
    } finally {
        $bw.Dispose()
        $fs.Dispose()
    }
}

$null = New-Item -ItemType Directory -Force -Path $LocalDataDir, $LogsDir, $DropDir, $VideosDir, $ImagesDir
Write-AppIconFile -OutPath $IconPath

# Sanity check that WinForms Icon loads the generated .ico without error
$testIcon = New-Object System.Drawing.Icon($IconPath)
$testIcon.Dispose()

$psExe = Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe"
$wshell = New-Object -ComObject WScript.Shell

$desktopShortcut = $wshell.CreateShortcut($DesktopShortcutPath)
$desktopShortcut.TargetPath = $psExe
$desktopShortcut.Arguments = "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$OpenAppScript`""
$desktopShortcut.WorkingDirectory = $ProjectRoot
$desktopShortcut.WindowStyle = 7
$desktopShortcut.IconLocation = "$IconPath,0"
$desktopShortcut.Description = "桌面直传 — 手机视频图片链接直传助手"
$desktopShortcut.Save()

$startupShortcut = $wshell.CreateShortcut($StartupShortcutPath)
$startupShortcut.TargetPath = $psExe
$startupShortcut.Arguments = "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$TrayHostScript`""
$startupShortcut.WorkingDirectory = $ProjectRoot
$startupShortcut.WindowStyle = 7
$startupShortcut.IconLocation = "$IconPath,0"
$startupShortcut.Description = "桌面直传后台托盘同步服务"
$startupShortcut.Save()

Write-Output "已创建应用图标：$IconPath"
Write-Output "已创建落盘目录：$DropDir"
Write-Output "已创建桌面快捷方式：$DesktopShortcutPath"
Write-Output "已创建开机自启项：$StartupShortcutPath"
