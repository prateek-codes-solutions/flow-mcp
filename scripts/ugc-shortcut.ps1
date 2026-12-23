# Puts a "UGC Ad Maker" shortcut on the desktop that starts the app (UGC Ad Maker.cmd in the repo folder).
# Run it once: powershell -ExecutionPolicy Bypass -File scripts\ugc-shortcut.ps1
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$target = Join-Path $repo 'UGC Ad Maker.cmd'
if (-not (Test-Path -LiteralPath $target)) { throw "Could not find '$target'. Run this script from inside the flow-mcp folder." }
$desktop = [Environment]::GetFolderPath('Desktop')
$link = Join-Path $desktop 'UGC Ad Maker.lnk'
$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($link)
$shortcut.TargetPath = $target
$shortcut.WorkingDirectory = $repo
$shortcut.Description = 'Make UGC video ads with Google Flow'
$shortcut.IconLocation = "$env:SystemRoot\System32\imageres.dll,18"
$shortcut.Save()
Write-Host "Shortcut created: $link"
