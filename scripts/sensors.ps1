param(
  [int]$IntervalMs = 1500
)

$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

function Get-IsAdmin {
  try {
    $id = [Security.Principal.WindowsIdentity]::GetCurrent()
    $p = New-Object Security.Principal.WindowsPrincipal($id)
    return $p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  } catch {
    return $false
  }
}

$isAdmin = Get-IsAdmin
$nvidiaSmi = (Get-Command 'nvidia-smi' -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source)

function Find-NbfcExe {
  $cmd = Get-Command 'nbfc' -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source
  if ($cmd) { return $cmd }
  $candidates = @(
    'C:\Program Files (x86)\NoteBook FanControl\nbfc.exe',
    'C:\Program Files\NoteBook FanControl\nbfc.exe'
  )
  foreach ($p in $candidates) {
    if (Test-Path $p) { return $p }
  }
  return $null
}

$nbfcExe = Find-NbfcExe

function Get-HardwareSystemInfo {
  $cs = Get-CimInstance -ClassName Win32_ComputerSystem -ErrorAction SilentlyContinue | Select-Object -First 1
  $bb = Get-CimInstance -ClassName Win32_BaseBoard -ErrorAction SilentlyContinue | Select-Object -First 1
  $cpu = Get-CimInstance -ClassName Win32_Processor -ErrorAction SilentlyContinue | Select-Object -First 1
  $memSticks = @(Get-CimInstance -ClassName Win32_PhysicalMemory -ErrorAction SilentlyContinue)
  $gpus = @(Get-CimInstance -ClassName Win32_VideoController -ErrorAction SilentlyContinue | Where-Object { $_.Name -and $_.Name -notmatch 'Virtual|Basic Display' })
  if ($gpus.Count -eq 0) {
    $gpus = @(Get-CimInstance -ClassName Win32_VideoController -ErrorAction SilentlyContinue | Where-Object { $_.Name })
  }
  $physDisks = @(Get-CimInstance -Namespace root\Microsoft\Windows\Storage -ClassName MSFT_PhysicalDisk -ErrorAction SilentlyContinue)
  $os = Get-CimInstance -ClassName Win32_OperatingSystem -ErrorAction SilentlyContinue | Select-Object -First 1

  $memSpeed = ($memSticks | Where-Object { $_.ConfiguredClockSpeed -gt 0 } | Select-Object -First 1).ConfiguredClockSpeed
  if (-not $memSpeed) {
    $memSpeed = ($memSticks | Where-Object { $_.Speed -gt 0 } | Select-Object -First 1).Speed
  }

  $disksOut = @()
  foreach ($d in $physDisks) {
    $media = switch ($d.MediaType) {
      3 { 'HDD' }
      4 { 'SSD' }
      5 { 'SCM' }
      default {
        if ($d.FriendlyName -match 'SSD|NVMe|M\.2') { 'SSD' } else { 'Disk' }
      }
    }
    $disksOut += [PSCustomObject]@{
      deviceId     = [string]$d.DeviceId
      friendlyName = [string]$d.FriendlyName
      mediaType    = $media
      sizeBytes    = [int64]$d.Size
      healthStatus = [string]$d.HealthStatus
    }
  }

  $gpusOut = @()
  foreach ($g in $gpus) {
    $vramBytes = if ($g.AdapterRAM) { [int64]$g.AdapterRAM } else { 0 }
    $gpusOut += [PSCustomObject]@{
      name      = [string]$g.Name
      vramBytes = $vramBytes
      driver    = [string]$g.DriverVersion
    }
  }

  return [PSCustomObject]@{
    type    = 'system'
    isAdmin = $isAdmin
    os      = if ($os) { "$($os.Caption) ($($os.Version))" } else { 'Windows' }
    device  = [PSCustomObject]@{
      manufacturer = if ($cs) { [string]$cs.Manufacturer } else { '' }
      model        = if ($cs) { [string]$cs.Model } else { '' }
      board        = if ($bb) { [string]$bb.Product } else { '' }
    }
    cpu     = [PSCustomObject]@{
      name          = if ($cpu) { ($cpu.Name -replace '\s+', ' ').Trim() } else { 'Unknown CPU' }
      cores         = if ($cpu) { [int]$cpu.NumberOfCores } else { 0 }
      threads       = if ($cpu) { [int]$cpu.NumberOfLogicalProcessors } else { 0 }
      maxClockMhz   = if ($cpu) { [int]$cpu.MaxClockSpeed } else { 0 }
    }
    memory  = [PSCustomObject]@{
      slotsUsed = $memSticks.Count
      speedMhz  = if ($memSpeed) { [int]$memSpeed } else { $null }
    }
    gpus    = $gpusOut
    disks   = $disksOut
    hasNvidiaSmi = [bool]$nvidiaSmi
    hasNbfc      = [bool]$nbfcExe
  }
}

function Get-OpenHardwareSensors {
  foreach ($ns in @('root\LibreHardwareMonitor', 'root\OpenHardwareMonitor')) {
    try {
      $sensors = @(Get-CimInstance -Namespace $ns -ClassName Sensor -ErrorAction Stop)
      if ($sensors.Count -gt 0) {
        return [PSCustomObject]@{
          namespace = $ns
          sensors   = $sensors
        }
      }
    } catch {}
  }
  return $null
}

function Get-SmartSsdTemperatures {
  $temps = @()

  # Strategy 1: Windows Storage Reliability Counter (NVMe and SATA when permitted)
  try {
    $rels = @(Get-CimInstance -Namespace root\Microsoft\Windows\Storage -ClassName MSFT_StorageReliabilityCounter -ErrorAction Stop)
    foreach ($r in $rels) {
      if ($null -ne $r.Temperature -and $r.Temperature -gt 0 -and $r.Temperature -lt 120) {
        $temps += [PSCustomObject]@{
          deviceId = [string]$r.DeviceId
          tempC    = [double]$r.Temperature
          tempMaxC = if ($r.TemperatureMax -gt 0) { [double]$r.TemperatureMax } else { $null }
          wear     = if ($null -ne $r.Wear) { [int]$r.Wear } else { $null }
          source   = 'Windows Storage Reliability'
        }
      }
    }
  } catch {}

  if ($temps.Count -gt 0) {
    return $temps
  }

  # Strategy 2: ATA SMART data via WMI (SATA SSDs, requires Administrator)
  try {
    $smartList = @(Get-CimInstance -Namespace root\WMI -ClassName MSStorageDriver_ATAPISmartData -ErrorAction Stop)
    foreach ($s in $smartList) {
      $bytes = $s.VendorSpecific
      if ($null -eq $bytes -or $bytes.Length -lt 362) { continue }
      $foundTemp = $null
      # SMART attributes start at offset 2, 12 bytes per entry, up to 30 entries
      for ($i = 2; $i + 11 -lt $bytes.Length -and $i -lt 362; $i += 12) {
        $attrId = [int]$bytes[$i]
        if ($attrId -eq 194 -or $attrId -eq 190) {
          $rawTemp = [int]$bytes[$i + 5]
          if ($rawTemp -gt 0 -and $rawTemp -lt 115) {
            $foundTemp = $rawTemp
            if ($attrId -eq 194) { break }
          }
        }
      }
      if ($null -ne $foundTemp) {
        $temps += [PSCustomObject]@{
          deviceId = [string]$s.InstanceName
          tempC    = [double]$foundTemp
          tempMaxC = $null
          wear     = $null
          source   = 'SMART Attribute 194'
        }
      }
    }
  } catch {}

  return $temps
}

function Get-CpuTemperature($hwm) {
  # Strategy 1: LibreHardwareMonitor / OpenHardwareMonitor
  if ($hwm) {
    $cpuTemp = $hwm.sensors | Where-Object {
      $_.SensorType -eq 'Temperature' -and (
        $_.Name -match 'CPU Package|Core Average|Core Max|Package|Tctl|Tdie' -or $_.Parent -match 'cpu'
      )
    } | Select-Object -First 1
    if ($cpuTemp -and $cpuTemp.Value -gt 0 -and $cpuTemp.Value -lt 125) {
      return [PSCustomObject]@{
        tempC  = [Math]::Round([double]$cpuTemp.Value, 1)
        source = ($hwm.namespace -replace 'root\\', '')
        zones  = @([PSCustomObject]@{ name = [string]$cpuTemp.Name; tempC = [Math]::Round([double]$cpuTemp.Value, 1) })
      }
    }
  }

  # Strategy 2: ThermalZoneInformation (no admin required on most Windows builds)
  try {
    $tz = @(Get-CimInstance -ClassName Win32_PerfFormattedData_Counters_ThermalZoneInformation -ErrorAction Stop)
    $zones = @()
    foreach ($z in $tz) {
      $c = $null
      if ($z.HighPrecisionTemperature -and $z.HighPrecisionTemperature -gt 2000) {
        $c = [Math]::Round(($z.HighPrecisionTemperature / 10.0) - 273.15, 1)
      } elseif ($z.Temperature -and $z.Temperature -gt 200) {
        $c = [Math]::Round($z.Temperature - 273.15, 1)
      }
      if ($null -ne $c -and $c -gt 0 -and $c -lt 125) {
        $zones += [PSCustomObject]@{ name = [string]$z.Name; tempC = $c }
      }
    }
    if ($zones.Count -gt 0) {
      $primary = ($zones | Sort-Object tempC -Descending | Select-Object -First 1)
      return [PSCustomObject]@{
        tempC  = $primary.tempC
        source = 'ACPI Thermal Zone'
        zones  = $zones
      }
    }
  } catch {}

  # Strategy 3: MSAcpi_ThermalZoneTemperature (requires admin)
  try {
    $acpi = @(Get-CimInstance -Namespace root\WMI -ClassName MSAcpi_ThermalZoneTemperature -ErrorAction Stop)
    $zones = @()
    foreach ($z in $acpi) {
      if ($z.CurrentTemperature -gt 2000) {
        $c = [Math]::Round(($z.CurrentTemperature / 10.0) - 273.15, 1)
        if ($c -gt 0 -and $c -lt 125) {
          $zones += [PSCustomObject]@{ name = [string]$z.InstanceName; tempC = $c }
        }
      }
    }
    if ($zones.Count -gt 0) {
      $primary = ($zones | Sort-Object tempC -Descending | Select-Object -First 1)
      return [PSCustomObject]@{
        tempC  = $primary.tempC
        source = 'WMI ACPI Thermal'
        zones  = $zones
      }
    }
  } catch {}

  return [PSCustomObject]@{
    tempC  = $null
    source = 'Unavailable'
    zones  = @()
  }
}

function Get-GpuMetrics($hwm) {
  $gpuResult = [PSCustomObject]@{
    name        = $null
    usagePct    = $null
    tempC       = $null
    tempStatus  = 'unavailable'
    vramUsedMb  = $null
    vramTotalMb = $null
    pstate      = $null
    source      = 'Unavailable'
  }

  # Strategy 1: NVIDIA SMI
  if ($nvidiaSmi) {
    try {
      $raw = & $nvidiaSmi --query-gpu=name,utilization.gpu,temperature.gpu,memory.used,memory.total,pstate --format=csv,noheader,nounits 2>$null
      if ($raw) {
        $line = ($raw | Select-Object -First 1).ToString().Trim()
        $parts = $line -split ',\s*'
        if ($parts.Count -ge 5) {
          $gpuResult.name = $parts[0].Trim()
          $u = 0.0
          if ([double]::TryParse($parts[1], [ref]$u)) { $gpuResult.usagePct = [Math]::Round($u, 1) }
          $t = 0.0
          if ([double]::TryParse($parts[2], [ref]$t)) {
            if ($t -gt 0 -and $t -lt 125) {
              $gpuResult.tempC = [Math]::Round($t, 1)
              $gpuResult.tempStatus = 'ok'
            } else {
              $gpuResult.tempC = $null
              $gpuResult.tempStatus = 'idle_or_unsupported'
            }
          }
          $vu = 0.0; $vt = 0.0
          if ([double]::TryParse($parts[3], [ref]$vu)) { $gpuResult.vramUsedMb = [Math]::Round($vu, 0) }
          if ([double]::TryParse($parts[4], [ref]$vt)) { $gpuResult.vramTotalMb = [Math]::Round($vt, 0) }
          if ($parts.Count -ge 6) { $gpuResult.pstate = $parts[5].Trim() }
          $gpuResult.source = 'NVIDIA SMI'
        }
      }
    } catch {}
  }

  # Enrich or fallback with LibreHardwareMonitor / OpenHardwareMonitor
  if ($hwm) {
    if ($null -eq $gpuResult.tempC) {
      $gTemp = $hwm.sensors | Where-Object { $_.SensorType -eq 'Temperature' -and $_.Parent -match 'gpu' } | Select-Object -First 1
      if ($gTemp -and $gTemp.Value -gt 0 -and $gTemp.Value -lt 125) {
        $gpuResult.tempC = [Math]::Round([double]$gTemp.Value, 1)
        $gpuResult.tempStatus = 'ok'
        if ($gpuResult.source -eq 'Unavailable') { $gpuResult.source = ($hwm.namespace -replace 'root\\', '') }
      }
    }
    if ($null -eq $gpuResult.usagePct) {
      $gLoad = $hwm.sensors | Where-Object { $_.SensorType -eq 'Load' -and $_.Name -match 'GPU Core' } | Select-Object -First 1
      if ($gLoad) {
        $gpuResult.usagePct = [Math]::Round([double]$gLoad.Value, 1)
        if ($gpuResult.source -eq 'Unavailable') { $gpuResult.source = ($hwm.namespace -replace 'root\\', '') }
      }
    }
  }

  return $gpuResult
}

function Get-StorageMetrics($hwm) {
  $ssdTempC = $null
  $ssdSource = if ($isAdmin) { 'Sensor not exposed' } else { 'Admin needed for SMART' }
  $ssdWear = $null

  if ($hwm) {
    $sTemp = $hwm.sensors | Where-Object { $_.SensorType -eq 'Temperature' -and $_.Parent -match 'hdd|nvme|ssd|storage' } | Select-Object -First 1
    if ($sTemp -and $sTemp.Value -gt 0 -and $sTemp.Value -lt 115) {
      $ssdTempC = [Math]::Round([double]$sTemp.Value, 1)
      $ssdSource = ($hwm.namespace -replace 'root\\', '')
    }
  }

  if ($null -eq $ssdTempC) {
    $smartTemps = @(Get-SmartSsdTemperatures)
    if ($smartTemps.Count -gt 0) {
      $ssdTempC = $smartTemps[0].tempC
      $ssdSource = $smartTemps[0].source
      $ssdWear = $smartTemps[0].wear
    }
  }

  $perf = Get-CimInstance -ClassName Win32_PerfFormattedData_PerfDisk_PhysicalDisk -Filter "Name='_Total'" -ErrorAction SilentlyContinue | Select-Object -First 1
  $activePct = if ($perf) { [Math]::Min(100, [Math]::Round([double]$perf.PercentDiskTime, 1)) } else { 0 }
  $readMbps = if ($perf) { [Math]::Round([double]$perf.DiskReadBytesPersec / 1048576.0, 2) } else { 0 }
  $writeMbps = if ($perf) { [Math]::Round([double]$perf.DiskWriteBytesPersec / 1048576.0, 2) } else { 0 }

  $volumes = @()
  try {
    $logical = @(Get-CimInstance -ClassName Win32_LogicalDisk -Filter "DriveType=3" -ErrorAction Stop)
    foreach ($v in $logical) {
      $sizeGb = [Math]::Round([double]$v.Size / 1073741824.0, 1)
      $freeGb = [Math]::Round([double]$v.FreeSpace / 1073741824.0, 1)
      $usedGb = [Math]::Round($sizeGb - $freeGb, 1)
      $usedPct = if ($sizeGb -gt 0) { [Math]::Round(($usedGb / $sizeGb) * 100.0, 1) } else { 0 }
      $volumes += [PSCustomObject]@{
        drive   = [string]$v.DeviceID
        label   = [string]$v.VolumeName
        sizeGb  = $sizeGb
        freeGb  = $freeGb
        usedGb  = $usedGb
        usedPct = $usedPct
      }
    }
  } catch {}

  return [PSCustomObject]@{
    tempC      = $ssdTempC
    tempSource = $ssdSource
    wearPct    = $ssdWear
    activePct  = $activePct
    readMbps   = $readMbps
    writeMbps  = $writeMbps
    volumes    = $volumes
  }
}

function Get-FanMetrics($hwm) {
  $fans = @()
  $primaryRpm = $null
  $primaryPct = $null
  $targetPct = $null
  $autoMode = $true
  $controllable = $false
  $backend = 'EC Driver Required'
  $configName = $null

  # Strategy 1: NoteBook FanControl (NBFC)
  if (-not $script:nbfcExe) { $script:nbfcExe = Find-NbfcExe }
  if ($script:nbfcExe) {
    try {
      $out = & $script:nbfcExe status -a 2>$null
      if ($out) {
        $text = ($out -join "`n")
        if ($text -match 'Selected config name\s*:\s*(.+)') { $configName = $Matches[1].Trim() }
        if ($text -match 'Current fan speed\s*:\s*([0-9.]+)') { $primaryPct = [Math]::Round([double]$Matches[1], 1) }
        if ($text -match 'Target fan speed\s*:\s*([0-9.]+)') { $targetPct = [Math]::Round([double]$Matches[1], 1) }
        if ($text -match 'Auto control enabled\s*:\s*(true|false)') { $autoMode = ($Matches[1].ToLower() -eq 'true') }
        $controllable = $true
        $backend = 'NoteBook FanControl (NBFC)'
        $fans += [PSCustomObject]@{
          name     = if ($configName) { $configName } else { 'System Fan' }
          rpm      = $null
          speedPct = $primaryPct
        }
      }
    } catch {}
  }

  # Strategy 2: LibreHardwareMonitor / OpenHardwareMonitor WMI
  if ($hwm) {
    $rpmSensors = @($hwm.sensors | Where-Object { $_.SensorType -eq 'Fan' -and $_.Value -ge 0 })
    $ctrlSensors = @($hwm.sensors | Where-Object { $_.SensorType -eq 'Control' -and $_.Value -ge 0 })

    foreach ($f in $rpmSensors) {
      $rpmVal = [Math]::Round([double]$f.Value, 0)
      if ($null -eq $primaryRpm -and $rpmVal -gt 0) { $primaryRpm = $rpmVal }
      $fans += [PSCustomObject]@{
        name     = [string]$f.Name
        rpm      = $rpmVal
        speedPct = $null
      }
    }

    if ($null -eq $primaryPct -and $ctrlSensors.Count -gt 0) {
      $primaryPct = [Math]::Round([double]$ctrlSensors[0].Value, 1)
    }

    if ($rpmSensors.Count -gt 0 -and $backend -eq 'EC Driver Required') {
      $backend = ($hwm.namespace -replace 'root\\', '')
    }
  }

  # Strategy 3: NVIDIA SMI GPU Fan %
  if ($null -eq $primaryPct -and $nvidiaSmi) {
    try {
      $rawFan = & $nvidiaSmi --query-gpu=fan.speed --format=csv,noheader,nounits 2>$null
      $fVal = 0.0
      if ($rawFan -and [double]::TryParse(($rawFan | Select-Object -First 1).ToString().Trim(), [ref]$fVal)) {
        $primaryPct = [Math]::Round($fVal, 1)
        if ($backend -eq 'EC Driver Required') { $backend = 'NVIDIA SMI' }
        $fans += [PSCustomObject]@{
          name     = 'GPU Fan'
          rpm      = $null
          speedPct = $primaryPct
        }
      }
    } catch {}
  }

  # Strategy 4: Standard WMI Win32_Fan
  if ($null -eq $primaryRpm) {
    try {
      $wmiFans = @(Get-CimInstance -ClassName Win32_Fan -ErrorAction Stop)
      foreach ($wf in $wmiFans) {
        if ($wf.DesiredSpeed -and $wf.DesiredSpeed -gt 0) {
          $primaryRpm = [int]$wf.DesiredSpeed
          $backend = 'Windows WMI'
          $fans += [PSCustomObject]@{
            name     = [string]$wf.Name
            rpm      = $primaryRpm
            speedPct = $null
          }
        }
      }
    } catch {}
  }

  return [PSCustomObject]@{
    rpm          = $primaryRpm
    speedPct     = $primaryPct
    targetPct    = $targetPct
    autoMode     = $autoMode
    controllable = $controllable
    backend      = $backend
    configName   = $configName
    fans         = $fans
  }
}

# Emit static system inventory once
$sysInfo = Get-HardwareSystemInfo
[Console]::Out.WriteLine(($sysInfo | ConvertTo-Json -Depth 6 -Compress))
[Console]::Out.Flush()

$tickCount = 0
$cachedVolumes = @()
$cachedSsdTemp = $null
$cachedSsdSource = if ($isAdmin) { 'Sensor not exposed' } else { 'Admin needed for SMART' }
$cachedSsdWear = $null

while ($true) {
  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  try {
    $hwm = Get-OpenHardwareSensors
    $cpuTemp = Get-CpuTemperature $hwm
    $gpu = Get-GpuMetrics $hwm
    $fan = Get-FanMetrics $hwm

    # Refresh storage reliability + volumes every 3 ticks (or first tick) to keep CPU overhead low
    $storage = $null
    if ($tickCount % 3 -eq 0) {
      $storage = Get-StorageMetrics $hwm
      $cachedVolumes = $storage.volumes
      $cachedSsdTemp = $storage.tempC
      $cachedSsdSource = $storage.tempSource
      $cachedSsdWear = $storage.wearPct
    } else {
      $perf = Get-CimInstance -ClassName Win32_PerfFormattedData_PerfDisk_PhysicalDisk -Filter "Name='_Total'" -ErrorAction SilentlyContinue | Select-Object -First 1
      $storage = [PSCustomObject]@{
        tempC      = $cachedSsdTemp
        tempSource = $cachedSsdSource
        wearPct    = $cachedSsdWear
        activePct  = if ($perf) { [Math]::Min(100, [Math]::Round([double]$perf.PercentDiskTime, 1)) } else { 0 }
        readMbps   = if ($perf) { [Math]::Round([double]$perf.DiskReadBytesPersec / 1048576.0, 2) } else { 0 }
        writeMbps  = if ($perf) { [Math]::Round([double]$perf.DiskWriteBytesPersec / 1048576.0, 2) } else { 0 }
        volumes    = $cachedVolumes
      }
    }

    $sample = [PSCustomObject]@{
      type    = 'sample'
      ts      = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
      isAdmin = $isAdmin
      cpuTemp = $cpuTemp
      gpu     = $gpu
      storage = $storage
      fan     = $fan
    }

    [Console]::Out.WriteLine(($sample | ConvertTo-Json -Depth 6 -Compress))
    [Console]::Out.Flush()
  } catch {
    $errObj = [PSCustomObject]@{
      type  = 'error'
      error = $_.Exception.Message
    }
    [Console]::Out.WriteLine(($errObj | ConvertTo-Json -Compress))
    [Console]::Out.Flush()
  }

  $tickCount++
  $sw.Stop()
  $sleepMs = [Math]::Max(250, $IntervalMs - [int]$sw.ElapsedMilliseconds)
  Start-Sleep -Milliseconds $sleepMs
}
