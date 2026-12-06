# SysPulse Hardware Monitor

A lightweight, zero-dependency, modern Windows hardware telemetry dashboard built with Node.js and native Windows sensors. No `npm install` or external build step required.

## Features

- **CPU Temperature (°C / °F)**: Live thermal arc gauge, dynamic color zones (Cool, Optimal, Warm, Hot), session min/avg/max tracking, and sparkline history.
- **CPU Usage (%)**: Live total utilization ring, per-core utilization bars, clock speed, and core/thread details.
- **GPU Telemetry**: Live GPU utilization %, VRAM usage bar, GPU temperature, power state, and multi-adapter detection via `nvidia-smi` and WMI.
- **RAM Usage (%)**: Live allocated GB/MB, percentage ring, memory module count, and clock speed.
- **Memory Free**: Dedicated headroom card tracking exact available GB/MB and live trend sparkline.
- **SSD Temperature (°C) & Storage**: Thermal arc gauge via Windows Storage Reliability / ATA SMART Attribute 194 / LibreHardwareMonitor, plus live Read/Write MB/s, Active %, and drive space bars.
- **Fan RPM & Speed Control**: Animated fan spinner, live RPM and duty % readout, Auto/Manual/Max Boost controls, speed presets, and instant Windows Cooling Policy (`Active` vs `Passive Quiet`) switching.
- **Modern Glassmorphic UI**: Dark and Light themes, interactive multi-series live timeline chart with hover tooltips, configurable warning alert thresholds, and adjustable refresh rates (`1s`, `2s`, `5s`).

## Requirements

- Windows 10 or Windows 11
- [Node.js 18+](https://nodejs.org/) (no third-party npm packages needed)

## Quick Start

1. Clone the repository:
   ```bash
   git clone https://github.com/alit3k/syspulse-monitor.git
   cd syspulse-monitor
   ```
2. Launch the app:
   - **Desktop Window (Standard Mode)**: Double-click `start.bat` (opens in a clean Edge/Chrome app window at `http://127.0.0.1:4782`).
   - **Administrator Mode (unlocks Windows SMART SSD temperature)**: Double-click `start-admin.bat` and accept the UAC prompt.
   - **Terminal Mode**: Run `npm start` or `node server.mjs`, then open `http://127.0.0.1:4782`.

## Sensor Modes & Optional Fan EC Setup

| Capability | Standard Mode (`start.bat`) | Admin Mode (`start-admin.bat`) | With Optional EC Drivers (`install-fan-drivers.bat`) |
| :--- | :--- | :--- | :--- |
| CPU Usage & Per-Core Load | Live | Live | Live |
| RAM Usage & Free Memory | Live | Live | Live |
| CPU Temperature (°C) | Live (ACPI Thermal Zone) | Live (ACPI / WMI) | Live (Package / Core via LHM) |
| GPU Load, VRAM & Temp | Live (`nvidia-smi`) | Live (`nvidia-smi`) | Live (`nvidia-smi` + LHM) |
| SSD Temperature (°C) | Restricted by Windows | Live (SMART / Storage Counter) | Live (SMART + LHM) |
| Windows Cooling Policy | Live (`Active` / `Passive`) | Live (`Active` / `Passive`) | Live (`Active` / `Passive`) |
| Laptop Fan RPM & Manual Speed % | Requires EC driver | Requires EC driver | Live (NBFC + LHM) |

### Unlocking Direct Laptop Fan RPM & Speed Control (Optional)
Many laptops lock fan RPM and PWM speed registers inside the motherboard Embedded Controller (EC). To unlock direct fan control on supported laptops:
1. Double-click `install-fan-drivers.bat` and approve the Windows UAC prompt.
2. The script automatically downloads official **NoteBook FanControl (NBFC)** and **LibreHardwareMonitor**, matches an EC profile for your laptop model, and starts them in the background.
3. SysPulse automatically hot-detects NBFC and LibreHardwareMonitor WMI sensors without needing a restart.

## Project Structure

```text
syspulse-monitor/
├── server.mjs                 # Zero-dependency Node.js HTTP + SSE telemetry server
├── scripts/
│   ├── sensors.ps1            # Persistent low-overhead PowerShell sensor collector
│   └── setup-fan-drivers.ps1  # Optional automated NBFC + LibreHardwareMonitor setup
├── public/
│   ├── index.html             # Dashboard layout & modals
│   ├── styles.css             # Modern dark/light glassmorphic styles
│   └── app.js                 # Live SSE client, gauges, sparklines & timeline canvas
├── start.bat                  # Standard desktop app launcher
├── start-admin.bat            # Elevated launcher for SMART & hardware sensors
└── install-fan-drivers.bat    # Optional one-click fan EC driver setup
```

## Local API Endpoints

- `GET /api/stream` : Server-Sent Events (SSE) live telemetry stream (`system`, `history`, `metrics`)
- `GET /api/metrics` : Latest JSON hardware snapshot
- `GET /api/system` : Static hardware inventory (CPU, RAM modules, GPUs, disks, board model)
- `GET /api/history` : Rolling 120-sample history buffer
- `POST /api/fan/control` : Fan mode (`auto`, `manual`, `boost`) and Windows cooling policy (`cooling_policy`)

## Configuration

Set a custom port with the `PORT` environment variable:
```powershell
$env:PORT=5050; node server.mjs
```

## License

MIT License. See [LICENSE](LICENSE) for details.
