$ErrorActionPreference = 'Continue'

$rootDir = Split-Path -Parent $PSScriptRoot
$toolsDir = Join-Path $rootDir 'tools'
New-Item -ItemType Directory -Force -Path $toolsDir | Out-Null

$nbfcInstaller = Join-Path $toolsDir 'NoteBookFanControl.1.6.3.setup.exe'
$lhmZip = Join-Path $toolsDir 'LibreHardwareMonitor.zip'
$lhmDir = Join-Path $toolsDir 'LibreHardwareMonitor'
$lhmExe = Join-Path $lhmDir 'LibreHardwareMonitor.exe'
$lhmConfig = Join-Path $lhmDir 'LibreHardwareMonitor.config'
$statusFile = Join-Path $toolsDir 'setup-status.json'

$cs = Get-CimInstance -ClassName Win32_ComputerSystem -ErrorAction SilentlyContinue | Select-Object -First 1
$deviceModel = if ($cs) { [string]$cs.Model } else { '' }
$deviceMaker = if ($cs) { [string]$cs.Manufacturer } else { '' }

$result = [ordered]@{
  startedAt      = (Get-Date).ToString('o')
  device         = "$deviceMaker $deviceModel".Trim()
  nbfcInstalled  = $false
  nbfcExitCode   = $null
  nbfcConfig     = $null
  nbfcStatus     = $null
  lhmStarted     = $false
  errors         = @()
}

# Download official releases if not already present locally
$headers = @{ 'User-Agent' = 'SysPulse-Setup' }
if (-not (Test-Path $nbfcInstaller)) {
  try {
    Write-Host 'Downloading NoteBook FanControl 1.6.3...'
    Invoke-WebRequest -Uri 'https://github.com/hirschmann/nbfc/releases/download/1.6.3/NoteBookFanControl.1.6.3.setup.exe' -OutFile $nbfcInstaller -Headers $headers -UseBasicParsing
  } catch {
    $result.errors += "NBFC download error: $($_.Exception.Message)"
  }
}

if (-not (Test-Path $lhmExe)) {
  try {
    Write-Host 'Downloading LibreHardwareMonitor...'
    $lhmRel = Invoke-RestMethod -Uri 'https://api.github.com/repos/LibreHardwareMonitor/LibreHardwareMonitor/releases/latest' -Headers $headers
    $asset = $lhmRel.assets | Where-Object { $_.name -eq 'LibreHardwareMonitor.zip' } | Select-Object -First 1
    $dlUrl = if ($asset) { $asset.browser_download_url } else { 'https://github.com/LibreHardwareMonitor/LibreHardwareMonitor/releases/download/v0.9.6/LibreHardwareMonitor.zip' }
    Invoke-WebRequest -Uri $dlUrl -OutFile $lhmZip -Headers $headers -UseBasicParsing
    if (Test-Path $lhmDir) { Remove-Item -Recurse -Force $lhmDir }
    Expand-Archive -Path $lhmZip -DestinationPath $lhmDir -Force
  } catch {
    $result.errors += "LHM download error: $($_.Exception.Message)"
  }
}

# 1. Install NoteBook FanControl (WiX Burn silent install)
$nbfcExe = 'C:\Program Files (x86)\NoteBook FanControl\nbfc.exe'
if (-not (Test-Path $nbfcExe) -and (Test-Path $nbfcInstaller)) {
  try {
    Write-Host 'Installing NoteBook FanControl...'
    $proc = Start-Process -FilePath $nbfcInstaller -ArgumentList '/install', '/quiet', '/norestart' -Wait -PassThru
    $result.nbfcExitCode = $proc.ExitCode
    Start-Sleep -Seconds 2
  } catch {
    $result.errors += "NBFC install error: $($_.Exception.Message)"
  }
}

if (-not (Test-Path $nbfcExe)) {
  $alt = 'C:\Program Files\NoteBook FanControl\nbfc.exe'
  if (Test-Path $alt) { $nbfcExe = $alt }
}

if (Test-Path $nbfcExe) {
  $result.nbfcInstalled = $true
  $nbfcDir = Split-Path -Parent $nbfcExe
  $configsDir = Join-Path $nbfcDir 'Configs'

  # Automatically match the closest NBFC config for this PC model
  $bestConfig = $null
  if (Test-Path $configsDir) {
    $xmlFiles = @(Get-ChildItem $configsDir -Filter '*.xml' | Select-Object -ExpandProperty BaseName)
    $tokens = @($deviceModel -split '\s+' | Where-Object { $_.Length -ge 2 })

    # Try exact model match first, then first token + manufacturer, then NBFC recommend
    if ($deviceModel) {
      $exact = $xmlFiles | Where-Object { $_ -like "*$deviceModel*" } | Select-Object -First 1
      if ($exact) { $bestConfig = $exact }
    }
    if (-not $bestConfig -and $tokens.Count -gt 0) {
      $firstTok = $tokens[0]
      $partial = $xmlFiles | Where-Object { $_ -like "*$firstTok*" } | Select-Object -First 1
      if ($partial) { $bestConfig = $partial }
    }
    if (-not $bestConfig) {
      try {
        $rec = (& $nbfcExe config -r 2>$null | Select-Object -First 1)
        if ($rec) { $bestConfig = $rec.ToString().Trim() }
      } catch {}
    }
  }

  if ($bestConfig) {
    $result.nbfcConfig = $bestConfig
    try {
      & $nbfcExe config --apply $bestConfig 2>&1 | Out-Null
      & $nbfcExe start --enabled 2>&1 | Out-Null
      Start-Sleep -Seconds 2
      $result.nbfcStatus = ((& $nbfcExe status -a 2>&1) -join "`n").Trim()
    } catch {
      $result.errors += "NBFC config error: $($_.Exception.Message)"
    }
  }
} else {
  $result.errors += 'nbfc.exe not found after installer finished'
}

# 2. Configure LibreHardwareMonitor to start minimized to tray & expose WMI sensors
if (Test-Path $lhmExe) {
  if (-not (Test-Path $lhmConfig)) {
    $cfgXml = @"
<?xml version="1.0" encoding="utf-8"?>
<configuration>
  <appSettings>
    <add key="minTrayMenuItem" value="true" />
    <add key="startMinMenuItem" value="true" />
    <add key="hddMenuItem" value="true" />
    <add key="mainboardMenuItem" value="true" />
    <add key="cpuMenuItem" value="true" />
    <add key="ramMenuItem" value="true" />
    <add key="gpuMenuItem" value="true" />
    <add key="fanControllerMenuItem" value="true" />
  </appSettings>
</configuration>
"@
    Set-Content -Path $lhmConfig -Value $cfgXml -Encoding UTF8
  }

  $existing = Get-Process -Name 'LibreHardwareMonitor' -ErrorAction SilentlyContinue
  if (-not $existing) {
    try {
      Start-Process -FilePath $lhmExe -WorkingDirectory $lhmDir -WindowStyle Minimized
      Start-Sleep -Seconds 2
    } catch {
      $result.errors += "LHM start error: $($_.Exception.Message)"
    }
  }
  $result.lhmStarted = [bool](Get-Process -Name 'LibreHardwareMonitor' -ErrorAction SilentlyContinue)
}

$result.finishedAt = (Get-Date).ToString('o')
$result | ConvertTo-Json -Depth 5 | Set-Content -Path $statusFile -Encoding UTF8
