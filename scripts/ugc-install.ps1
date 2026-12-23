# UGC Ad Maker: one-command installer for Windows. Paste this line into PowerShell and press Enter:
#
#   irm https://raw.githubusercontent.com/prateek-codes-solutions/flow-mcp/main/scripts/ugc-install.ps1 | iex
#
# It installs what is missing (Node.js, Git, Chrome, FFmpeg, the Antigravity CLI), signs the Antigravity CLI in,
# downloads and builds the app into $HOME\flow-mcp, puts an icon on the desktop and opens the app. Running the line
# again repairs and updates the install. It never changes the execution policy. Log: ~\.ugc-ad-maker\install.log
#
# Runs through iex, so there is no param() block. Test knobs (env vars):
#   UGC_INSTALL_DIR  install folder instead of $HOME\flow-mcp
#   UGC_REPO_URL     repo to clone instead of the GitHub fork (its path must still contain prateek-codes-solutions/flow-mcp)
#   UGC_AGY          path to the agy executable to use (a fake agy.cmd in tests)
#   UGC_NO_SHORTCUT  1 = do not create the desktop icon
#   UGC_NO_START     1 = do not start the app
#
# Windows PowerShell 5.1 compatible. Everything runs in a child scope so nothing leaks into the friend's session.

& {
  $ErrorActionPreference = 'Continue'
  $ProgressPreference = 'SilentlyContinue'
  try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch {}

  $FORK = 'prateek-codes-solutions/flow-mcp'
  $repoUrl = if ($env:UGC_REPO_URL) { $env:UGC_REPO_URL } else { "https://github.com/$FORK.git" }
  $dir = if ($env:UGC_INSTALL_DIR) { $env:UGC_INSTALL_DIR } else { Join-Path $HOME 'flow-mcp' }
  $appHome = Join-Path $env:USERPROFILE '.ugc-ad-maker'
  $healthUrl = 'http://127.0.0.1:8850/api/health'
  $state = @{ stop = $null; agy = $null; installed = @() }
  $env:GIT_TERMINAL_PROMPT = '0'

  function Show-Step([int]$n, [string]$text) { Write-Host ''; Write-Host "[$n/7] $text" -ForegroundColor Cyan }
  function Show-Ok([string]$text) { Write-Host "  OK  $text" -ForegroundColor Green }
  function Show-Busy([string]$text) { Write-Host "  ... $text" -ForegroundColor Yellow }
  function Show-Problem([string]$text) { Write-Host "  !!  $text" -ForegroundColor Red }
  function Show-Say([string]$text) { Write-Host "      $text" }
  function Stop-Install([string]$text) { $state.stop = $text; throw 'ugc-stop' }

  # Read-Host fails when there is no console to read from; then just carry on.
  function Wait-Enter([string]$text) { try { $null = Read-Host "      $text" } catch {} }

  # Runs a program, hides its output, returns exit code and output lines (stdout + stderr).
  function Invoke-Quiet([string]$exe, [string[]]$argList) {
    try {
      $out = & $exe @argList 2>&1 | ForEach-Object { "$_" }
      return @{ code = $LASTEXITCODE; out = @($out) }
    } catch {
      return @{ code = -1; out = @("$_") }
    }
  }
  function Show-Tail($lines, [int]$n) { @($lines) | Select-Object -Last $n | ForEach-Object { Write-Host "      $_" -ForegroundColor DarkGray } }

  # PATH as Windows has it now (installers change the registry, not this window), plus winget's links folder.
  function Update-SessionPath {
    $parts = @()
    foreach ($scope in 'Machine', 'User') {
      $v = [Environment]::GetEnvironmentVariable('Path', $scope)
      if ($v) { $parts += [Environment]::ExpandEnvironmentVariables($v) -split ';' }
    }
    $parts += Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Links'
    $parts += $env:Path -split ';'
    $seen = @{}
    $keep = foreach ($p in $parts) {
      $t = $p.Trim()
      if ($t -and -not $seen.ContainsKey($t.ToLower())) { $seen[$t.ToLower()] = 1; $t }
    }
    $env:Path = $keep -join ';'
  }

  function Get-Exe([string]$name) {
    $c = Get-Command $name -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($c) { return $c.Source }
    return $null
  }

  function Get-NodeMajor {
    if (-not (Get-Exe 'node.exe')) { return $null }
    $r = Invoke-Quiet 'node.exe' @('--version')
    if ("$($r.out)" -match 'v(\d+)\.') { return [int]$Matches[1] }
    return $null
  }

  # The same places src/chrome.ts looks.
  function Find-Chrome {
    $paths = @(
      'C:\Program Files\Google\Chrome\Application\chrome.exe',
      'C:\Program Files (x86)\Google\Chrome\Application\chrome.exe',
      (Join-Path $env:LOCALAPPDATA 'Google\Chrome\Application\chrome.exe')
    )
    foreach ($p in $paths) { if (Test-Path -LiteralPath $p) { return $p } }
    return $null
  }

  function Install-Package([string]$id, [string]$name) {
    if (-not (Get-Exe 'winget.exe')) {
      Start-Process 'https://apps.microsoft.com/detail/9NBLGGH4NNS1'
      Stop-Install "Windows is missing 'App Installer', which this setup needs to install $name. A Microsoft Store page just opened: click Get (or Update), wait until it finishes, then paste the line into PowerShell again."
    }
    Show-Busy "installing $name. If Windows asks for permission, click Yes. This can take a few minutes..."
    & winget.exe install -e --id $id --source winget --silent --accept-package-agreements --accept-source-agreements
    Update-SessionPath
    $state.installed += $name
  }

  # The agy the app will use: PATH (an .exe, like the app's `where agy`), else the default install folder.
  function Find-Agy {
    if ($env:UGC_AGY) { if (Test-Path -LiteralPath $env:UGC_AGY) { return $env:UGC_AGY } else { return $null } }
    $exe = Get-Exe 'agy.exe'
    if ($exe) { return $exe }
    $local = Join-Path $env:LOCALAPPDATA 'agy\bin\agy.exe'
    if (Test-Path -LiteralPath $local) { return $local }
    return $null
  }

  function Test-SignedIn { (Invoke-Quiet $state.agy @('login', '--status')).code -eq 0 }

  # `agy login` opens the browser. Whether it waits for the sign-in or returns at once, poll --status every 3 s
  # (up to 5 min) until the sign-in shows up; a login that ends with an error counts as a failed try.
  function Invoke-BrowserLogin {
    Write-Host ''
    Write-Host '      A browser page will open. Sign in with your Google account and click Allow,' -ForegroundColor White
    Write-Host '      then come back to this window.' -ForegroundColor White
    Write-Host ''
    try {
      $p = Start-Process -FilePath $state.agy -ArgumentList 'login' -NoNewWindow -PassThru
      $null = $p.Handle
    } catch {
      Show-Problem "Could not start the Antigravity sign-in: $($_.Exception.Message)"
      return $false
    }
    $end = (Get-Date).AddMinutes(5)
    while ((Get-Date) -lt $end) {
      Start-Sleep -Seconds 3
      if (Test-SignedIn) {
        if (-not $p.WaitForExit(10000)) { try { $p.Kill() } catch {} }
        return $true
      }
      if ($p.HasExited -and $p.ExitCode -ne 0) { return $false }
    }
    if (-not $p.HasExited) { try { $p.Kill() } catch {} }
    return $false
  }

  # Exactly how the app uses agy: in the background, JSON out.
  function Test-Background {
    New-Item -ItemType Directory -Force -Path $appHome | Out-Null
    Push-Location $appHome
    try {
      $out = @(& $state.agy -p 'Reply with the single word OK' --output-format json --print-timeout 120s 2>$null) -join "`n"
    } catch {
      $out = "$_"
    } finally {
      Pop-Location
    }
    $state.agyOut = $out
    return ($out -match '"status"\s*:\s*"SUCCESS"')
  }

  function Get-AppHealth {
    try { return (Invoke-RestMethod -Uri $healthUrl -TimeoutSec 3 -UseBasicParsing).name -eq 'ugc-ad-maker' } catch { return $false }
  }

  # ------------------------------------------------------------------------------------------------------------------
  try {
    New-Item -ItemType Directory -Force -Path $appHome | Out-Null
    try { Start-Transcript -Path (Join-Path $appHome 'install.log') -Force | Out-Null; $state.transcript = $true } catch {}

    Write-Host ''
    Write-Host '  ==============================================' -ForegroundColor Magenta
    Write-Host '     UGC Ad Maker setup' -ForegroundColor Magenta
    Write-Host '     Takes about 10-15 minutes. Keep this window open.' -ForegroundColor Magenta
    Write-Host '  ==============================================' -ForegroundColor Magenta

    # 1 ------------------------------------------------------------------------------------------------------------
    Show-Step 1 'Checking this computer'
    if ([Environment]::OSVersion.Version.Major -lt 10 -or -not [Environment]::Is64BitOperatingSystem) {
      Stop-Install 'UGC Ad Maker needs 64-bit Windows 10 or Windows 11.'
    }
    Show-Ok 'Windows 10/11, 64-bit'
    Update-SessionPath
    if (Get-Exe 'winget.exe') { Show-Ok 'Windows package installer (winget) found' }
    else { Show-Say 'winget not found (only needed if something has to be installed)' }
    try { $null = Invoke-WebRequest -Uri 'https://github.com' -Method Head -TimeoutSec 20 -UseBasicParsing }
    catch { Stop-Install 'Cannot reach the internet (github.com). Check your Wi-Fi or network, then paste the line again.' }
    Show-Ok 'Internet is working'

    # 2 ------------------------------------------------------------------------------------------------------------
    Show-Step 2 'Installing the tools the app needs (only what is missing)'
    $node = Get-NodeMajor
    if ($null -eq $node) { Install-Package 'OpenJS.NodeJS.LTS' 'Node.js' }
    elseif ($node -lt 22) { Show-Say "Node.js $node is too old (22 or newer is needed)."; Install-Package 'OpenJS.NodeJS.LTS' 'Node.js' }
    if (-not (Get-Exe 'git.exe')) { Install-Package 'Git.Git' 'Git' }
    if (-not (Find-Chrome)) { Install-Package 'Google.Chrome' 'Google Chrome' }
    if (-not ((Get-Exe 'ffmpeg.exe') -and (Get-Exe 'ffprobe.exe'))) { Install-Package 'Gyan.FFmpeg' 'FFmpeg' }

    $missing = @()
    $node = Get-NodeMajor
    if ($null -eq $node) { $missing += 'Node.js' }
    elseif ($node -lt 22) { $missing += "Node.js 22 or newer (this computer uses version $node from $(Get-Exe 'node.exe'); remove that old Node.js in Settings > Apps)" }
    else { Show-Ok "Node.js $((Invoke-Quiet 'node.exe' @('--version')).out)" }
    if (Get-Exe 'git.exe') { Show-Ok 'Git' } else { $missing += 'Git' }
    if (Find-Chrome) { Show-Ok 'Google Chrome' } else { $missing += 'Google Chrome (you can also install it from https://www.google.com/chrome)' }
    if ((Get-Exe 'ffmpeg.exe') -and (Get-Exe 'ffprobe.exe')) { Show-Ok 'FFmpeg' } else { $missing += 'FFmpeg' }
    if ($missing.Count -gt 0) {
      Stop-Install ("Still missing after installing: " + ($missing -join ', ') + ". If Windows asked for permission, it needs a Yes. Close this window, open a new PowerShell and paste the line again.")
    }

    # 3 ------------------------------------------------------------------------------------------------------------
    Show-Step 3 'Antigravity command-line tool (writes the ad scripts)'
    $state.agy = Find-Agy
    if (-not $state.agy) {
      Show-Busy 'installing the Antigravity CLI...'
      # Google's installer downloads agy.exe (SHA-512 checked) to %LOCALAPPDATA%\agy\bin\agy.exe and then runs
      # `agy install`, which adds that folder to PATH. It sets StrictMode and ErrorActionPreference=Stop at its top,
      # so it runs as its own script block here to keep those out of this script.
      try {
        $agyInstaller = Invoke-RestMethod -Uri 'https://antigravity.google/cli/install.ps1' -UseBasicParsing
        & ([scriptblock]::Create($agyInstaller))
      } catch {
        Show-Problem "The Antigravity installer said: $($_.Exception.Message)"
      }
      Update-SessionPath
      $state.agy = Find-Agy
      if ($state.agy) { $state.installed += 'Antigravity CLI' }
    }
    if (-not $state.agy) { Stop-Install 'The Antigravity CLI (agy) could not be installed. Check the internet, then paste the line again.' }
    $v = Invoke-Quiet $state.agy @('--version')
    if ($v.code -ne 0) { Show-Tail $v.out 10; Stop-Install "The Antigravity CLI is installed at $($state.agy) but does not start." }
    Show-Ok "Antigravity CLI $(($v.out | Select-Object -First 1))"

    # 4 ------------------------------------------------------------------------------------------------------------
    Show-Step 4 'Signing in to Antigravity'
    $signed = Test-SignedIn
    if (-not $signed) {
      for ($try = 1; $try -le 3 -and -not $signed; $try++) {
        if ($try -gt 1) { Show-Problem 'Not signed in yet.'; Wait-Enter 'Press Enter to open the sign-in page again' }
        $signed = Invoke-BrowserLogin
      }
      if (-not $signed) {
        Show-Problem 'The browser sign-in did not work. Trying another way.'
        Show-Say 'A web address appears below. Open it in your browser, sign in, click Allow, then copy the code'
        Show-Say 'it shows, paste it here and press Enter.'
        & $state.agy login --no-browser
        $signed = Test-SignedIn
      }
      if (-not $signed) { Stop-Install 'Antigravity is not signed in. Paste the line again and sign in with your Google account when the page opens.' }
    }
    $who = (Invoke-Quiet $state.agy @('login', '--status')).out | Select-Object -First 1
    if ($who) { Show-Ok $who } else { Show-Ok 'Signed in' }

    # 5 ------------------------------------------------------------------------------------------------------------
    Show-Step 5 'Checking that Antigravity works in the background (up to 2 minutes)'
    if (-not (Test-Background)) {
      Show-Problem 'Antigravity is signed in but could not answer a test question. Its answer was:'
      Show-Tail ($state.agyOut -split "`n") 5
      Show-Say 'Usually signing in again fixes this.'
      Wait-Enter 'Press Enter to sign in again'
      # Already signed in, so --status cannot tell when this sign-in is done: let the friend say so.
      Write-Host '      A browser page will open. Sign in with your Google account and click Allow.' -ForegroundColor White
      & $state.agy login
      Wait-Enter 'When you have clicked Allow in the browser, press Enter here'
      Show-Busy 'checking again...'
      if (-not (Test-Background)) {
        Show-Tail ($state.agyOut -split "`n") 5
        Stop-Install 'Antigravity still cannot answer in the background, so the app could not write ad scripts. Check that your Google account can use Antigravity, then paste the line again.'
      }
    }
    Show-Ok 'Antigravity answered'

    # 6 ------------------------------------------------------------------------------------------------------------
    Show-Step 6 "Getting UGC Ad Maker into $dir"
    $empty = (Test-Path -LiteralPath $dir) -and -not (Get-ChildItem -LiteralPath $dir -Force | Select-Object -First 1)
    if (-not (Test-Path -LiteralPath $dir) -or $empty) {
      Show-Busy 'downloading the app...'
      $r = Invoke-Quiet 'git.exe' @('clone', '--branch', 'main', $repoUrl, $dir)
      if ($r.code -ne 0) { Show-Tail $r.out 20; Stop-Install 'Could not download the app. Check the internet, then paste the line again.' }
    } else {
      $origin = ''
      if (Test-Path -LiteralPath (Join-Path $dir '.git')) { $origin = "$((Invoke-Quiet 'git.exe' @('-C', $dir, 'remote', 'get-url', 'origin')).out)" }
      if (-not $origin.Replace('\', '/').ToLower().Contains($FORK)) {
        Stop-Install "The folder $dir already exists and is not a UGC Ad Maker copy, so it was left alone. Rename or move that folder, then paste the line again."
      }
      Show-Busy 'updating the app to the newest version...'
      foreach ($gitArgs in @(@('fetch', 'origin', 'main'), @('checkout', '-f', 'main'), @('reset', '--hard', 'origin/main'))) {
        $r = Invoke-Quiet 'git.exe' (@('-C', $dir) + $gitArgs)
        if ($r.code -ne 0) { Show-Tail $r.out 20; Stop-Install "Could not update the app in $dir (git $($gitArgs -join ' ') failed)." }
      }
    }
    Show-Ok "App version $((Invoke-Quiet 'git.exe' @('-C', $dir, 'log', '-1', '--format=%h %cs')).out)"

    # npm.cmd, never npm/npm.ps1: on a fresh Windows the .ps1 shim is blocked by the execution policy.
    Push-Location -LiteralPath $dir
    try {
      Show-Busy 'installing what the app needs (a few minutes)...'
      $r = Invoke-Quiet 'npm.cmd' @('install', '--no-audit', '--no-fund')
      if ($r.code -ne 0) { Show-Tail $r.out 20; Stop-Install 'Installing what the app needs failed (npm install).' }
      Show-Ok 'App parts installed'
      Show-Busy 'preparing the app...'
      $r = Invoke-Quiet 'npm.cmd' @('run', 'build')
      if ($r.code -ne 0) { Show-Tail $r.out 20; Stop-Install 'Preparing the app failed (npm run build).' }
      Show-Ok 'App ready'
    } finally {
      Pop-Location
    }

    # 7 ------------------------------------------------------------------------------------------------------------
    Show-Step 7 'Desktop icon and start'
    if ($env:UGC_NO_SHORTCUT -eq '1') { Show-Say 'Desktop icon skipped (UGC_NO_SHORTCUT=1)' }
    else {
      $r = Invoke-Quiet 'powershell.exe' @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', (Join-Path $dir 'scripts\ugc-shortcut.ps1'))
      if ($r.code -ne 0) { Show-Tail $r.out 10; Stop-Install 'Could not put the UGC Ad Maker icon on the desktop.' }
      Show-Ok 'UGC Ad Maker icon is on the desktop'
    }
    $opened = $false
    if (Get-AppHealth) {
      Show-Ok 'UGC Ad Maker is already running. Opening it.'
      Start-Process 'http://127.0.0.1:8850'
      $opened = $true
    } elseif ($env:UGC_NO_START -eq '1') {
      Show-Say 'Start skipped (UGC_NO_START=1)'
    } else {
      Show-Busy 'starting UGC Ad Maker (a black window opens; keep it open)...'
      Start-Process -FilePath (Join-Path $dir 'UGC Ad Maker.cmd') -WorkingDirectory $dir
      $end = (Get-Date).AddSeconds(120)
      while (-not $opened -and (Get-Date) -lt $end) { Start-Sleep -Seconds 2; $opened = Get-AppHealth }
      if (-not $opened) { Stop-Install 'The app did not start. Look at the black UGC Ad Maker window for the reason.' }
      Show-Ok 'UGC Ad Maker is running'
    }

    Write-Host ''
    Write-Host '  ==============================================' -ForegroundColor Green
    Write-Host '     All done!' -ForegroundColor Green
    Write-Host '  ==============================================' -ForegroundColor Green
    if ($state.installed.Count -gt 0) { Show-Say ('Installed now: ' + ($state.installed -join ', ')) }
    else { Show-Say 'Node.js, Git, Chrome, FFmpeg and Antigravity were already installed.' }
    if ($opened) {
      Show-Say 'UGC Ad Maker is open in your browser. Next time, double-click the UGC Ad Maker icon on your desktop.'
    } else {
      Show-Say 'Next time, double-click the UGC Ad Maker icon on your desktop.'
    }
    Show-Say "Your ads are saved in your Videos folder, under UGC Ads ($(Join-Path $HOME 'Videos\UGC Ads'))."
    Show-Say 'Paste the same line again any time to repair or update the app.'
  } catch {
    Write-Host ''
    if ($state.stop) { Show-Problem $state.stop }
    else { Show-Problem "Something unexpected went wrong: $($_.Exception.Message)" }
    Write-Host ''
    Write-Host '  Setup stopped. Send a screenshot of this window to whoever sent you this.' -ForegroundColor Red
    Write-Host "  (The full log is in $(Join-Path $appHome 'install.log'))" -ForegroundColor DarkGray
  } finally {
    if ($state.transcript) { try { Stop-Transcript | Out-Null } catch {} }
  }
}
