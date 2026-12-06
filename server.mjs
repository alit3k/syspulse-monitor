import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.join(__dirname, 'public');
const SENSOR_SCRIPT = path.join(__dirname, 'scripts', 'sensors.ps1');

const PORT = Number(process.env.PORT || 4782);
const HOST = '127.0.0.1';
const HISTORY_LIMIT = 120;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

// CPU usage sampling via native Node.js os.cpus()
let prevCpus = os.cpus();

function sampleCpuUsage() {
  const current = os.cpus();
  let totalIdle = 0;
  let totalTick = 0;
  const cores = [];

  for (let i = 0; i < current.length; i++) {
    const prev = prevCpus[i] || current[i];
    const curr = current[i];
    const idleDiff = curr.times.idle - prev.times.idle;
    const totalDiff =
      (curr.times.user - prev.times.user) +
      (curr.times.nice - prev.times.nice) +
      (curr.times.sys - prev.times.sys) +
      (curr.times.irq - prev.times.irq) +
      idleDiff;

    const usage = totalDiff > 0 ? Math.max(0, Math.min(100, (1 - idleDiff / totalDiff) * 100)) : 0;
    cores.push({
      id: i,
      usagePct: Number(usage.toFixed(1)),
      speedMhz: curr.speed
    });

    totalIdle += idleDiff;
    totalTick += totalDiff;
  }

  prevCpus = current;
  const totalUsage = totalTick > 0 ? Math.max(0, Math.min(100, (1 - totalIdle / totalTick) * 100)) : 0;
  const avgSpeedMhz = current.length
    ? Math.round(current.reduce((acc, c) => acc + c.speed, 0) / current.length)
    : 0;

  return {
    usagePct: Number(totalUsage.toFixed(1)),
    speedMhz: avgSpeedMhz,
    cores
  };
}

function sampleMemory() {
  const totalBytes = os.totalmem();
  const freeBytes = os.freemem();
  const usedBytes = Math.max(0, totalBytes - freeBytes);
  const gb = 1024 * 1024 * 1024;
  const mb = 1024 * 1024;

  return {
    totalBytes,
    usedBytes,
    freeBytes,
    totalGb: Number((totalBytes / gb).toFixed(2)),
    usedGb: Number((usedBytes / gb).toFixed(2)),
    freeGb: Number((freeBytes / gb).toFixed(2)),
    freeMb: Math.round(freeBytes / mb),
    usedPct: Number(((usedBytes / totalBytes) * 100).toFixed(1)),
    freePct: Number(((freeBytes / totalBytes) * 100).toFixed(1))
  };
}

// Shared live state
let systemInfo = {
  hostname: os.hostname(),
  platform: os.platform(),
  release: os.release(),
  arch: os.arch(),
  uptimeSec: Math.floor(os.uptime()),
  isAdmin: false,
  os: `Windows (${os.release()})`,
  device: {
    manufacturer: '',
    model: '',
    board: ''
  },
  cpu: {
    name: os.cpus()[0]?.model?.trim() || 'Unknown CPU',
    cores: os.cpus().length,
    threads: os.cpus().length,
    maxClockMhz: os.cpus()[0]?.speed || 0
  },
  memory: {
    totalGb: Number((os.totalmem() / (1024 ** 3)).toFixed(2)),
    slotsUsed: null,
    speedMhz: null
  },
  gpus: [],
  disks: [],
  hasNvidiaSmi: false,
  hasNbfc: false
};

let coolingPolicy = 'active';

function findNbfcPath() {
  const candidates = [
    'C:\\Program Files (x86)\\NoteBook FanControl\\nbfc.exe',
    'C:\\Program Files\\NoteBook FanControl\\nbfc.exe'
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function execFileAsync(cmd, args) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { windowsHide: true, timeout: 8000 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(stderr?.trim() || err.message));
      resolve(stdout?.trim() || '');
    });
  });
}

let latestSensor = {
  cpuTemp: { tempC: null, source: 'Initializing', zones: [] },
  gpu: {
    name: null,
    usagePct: null,
    tempC: null,
    tempStatus: 'initializing',
    vramUsedMb: null,
    vramTotalMb: null,
    pstate: null,
    source: 'Initializing'
  },
  storage: {
    tempC: null,
    tempSource: 'Initializing',
    wearPct: null,
    activePct: 0,
    readMbps: 0,
    writeMbps: 0,
    volumes: []
  },
  fan: {
    rpm: null,
    speedPct: null,
    targetPct: null,
    autoMode: true,
    controllable: false,
    backend: 'Initializing',
    configName: null,
    fans: []
  }
};

const history = [];
const sseClients = new Set();

function buildSnapshot() {
  const cpuUsage = sampleCpuUsage();
  const memory = sampleMemory();
  const ts = Date.now();

  const snapshot = {
    ts,
    uptimeSec: Math.floor(os.uptime()),
    isAdmin: systemInfo.isAdmin,
    cpu: {
      usagePct: cpuUsage.usagePct,
      speedMhz: cpuUsage.speedMhz,
      cores: cpuUsage.cores,
      tempC: latestSensor.cpuTemp?.tempC ?? null,
      tempSource: latestSensor.cpuTemp?.source ?? 'Unavailable',
      zones: latestSensor.cpuTemp?.zones ?? []
    },
    memory,
    gpu: {
      name: latestSensor.gpu?.name || systemInfo.gpus?.[0]?.name || 'GPU',
      usagePct: latestSensor.gpu?.usagePct ?? null,
      tempC: latestSensor.gpu?.tempC ?? null,
      tempStatus: latestSensor.gpu?.tempStatus ?? 'unavailable',
      vramUsedMb: latestSensor.gpu?.vramUsedMb ?? null,
      vramTotalMb: latestSensor.gpu?.vramTotalMb ?? null,
      pstate: latestSensor.gpu?.pstate ?? null,
      source: latestSensor.gpu?.source ?? 'Unavailable'
    },
    storage: {
      model: systemInfo.disks?.[0]?.friendlyName || 'Primary Drive',
      mediaType: systemInfo.disks?.[0]?.mediaType || 'SSD',
      tempC: latestSensor.storage?.tempC ?? null,
      tempSource: latestSensor.storage?.tempSource ?? 'Unavailable',
      wearPct: latestSensor.storage?.wearPct ?? null,
      activePct: latestSensor.storage?.activePct ?? 0,
      readMbps: latestSensor.storage?.readMbps ?? 0,
      writeMbps: latestSensor.storage?.writeMbps ?? 0,
      volumes: latestSensor.storage?.volumes ?? []
    },
    fan: {
      rpm: latestSensor.fan?.rpm ?? null,
      speedPct: latestSensor.fan?.speedPct ?? null,
      targetPct: latestSensor.fan?.targetPct ?? null,
      autoMode: latestSensor.fan?.autoMode ?? true,
      controllable: Boolean(latestSensor.fan?.controllable),
      backend: latestSensor.fan?.backend ?? 'EC Driver Required',
      configName: latestSensor.fan?.configName ?? null,
      coolingPolicy,
      fans: latestSensor.fan?.fans ?? []
    }
  };

  history.push({
    ts: snapshot.ts,
    cpuUsage: snapshot.cpu.usagePct,
    cpuTemp: snapshot.cpu.tempC,
    gpuUsage: snapshot.gpu.usagePct,
    gpuTemp: snapshot.gpu.tempC,
    ramUsage: snapshot.memory.usedPct,
    memFreeGb: snapshot.memory.freeGb,
    ssdTemp: snapshot.storage.tempC
  });

  if (history.length > HISTORY_LIMIT) {
    history.shift();
  }

  return snapshot;
}

// Persistent PowerShell telemetry worker
let sensorProc = null;
let shuttingDown = false;

function startSensorWorker() {
  if (shuttingDown) return;

  sensorProc = spawn(
    'powershell.exe',
    ['-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', SENSOR_SCRIPT, '-IntervalMs', '1500'],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
  );

  let buffer = '';

  sensorProc.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() || '';

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('{')) continue;
      try {
        const msg = JSON.parse(trimmed);
        if (msg.type === 'system') {
          systemInfo = {
            ...systemInfo,
            isAdmin: Boolean(msg.isAdmin),
            os: msg.os || systemInfo.os,
            device: msg.device || systemInfo.device,
            cpu: {
              ...systemInfo.cpu,
              ...(msg.cpu || {})
            },
            memory: {
              ...systemInfo.memory,
              ...(msg.memory || {})
            },
            gpus: Array.isArray(msg.gpus) ? msg.gpus : [],
            disks: Array.isArray(msg.disks) ? msg.disks : [],
            hasNvidiaSmi: Boolean(msg.hasNvidiaSmi),
            hasNbfc: Boolean(msg.hasNbfc)
          };
          broadcastEvent('system', systemInfo);
        } else if (msg.type === 'sample') {
          if (typeof msg.isAdmin === 'boolean') {
            systemInfo.isAdmin = msg.isAdmin;
          }
          latestSensor = {
            cpuTemp: msg.cpuTemp || latestSensor.cpuTemp,
            gpu: msg.gpu || latestSensor.gpu,
            storage: msg.storage || latestSensor.storage,
            fan: msg.fan || latestSensor.fan
          };
        }
      } catch {
        // Ignore malformed partial JSON lines
      }
    }
  });

  sensorProc.stderr.on('data', () => {
    // Keep console clean on restricted WMI queries
  });

  sensorProc.on('exit', () => {
    if (!shuttingDown) {
      setTimeout(startSensorWorker, 3000);
    }
  });
}

function broadcastEvent(eventName, payload) {
  const data = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(data);
    } catch {
      sseClients.delete(res);
    }
  }
}

let latestSnapshot = buildSnapshot();

// Broadcast fast 1-second metrics loop
const metricsTimer = setInterval(() => {
  latestSnapshot = buildSnapshot();
  broadcastEvent('metrics', latestSnapshot);
}, 1000);

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 16384) reject(new Error('Body too large'));
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

async function handleFanControl(req, res) {
  try {
    const body = await readRequestBody(req);
    const { action, speedPct, policy } = body;

    if (action === 'cooling_policy') {
      const val = policy === 'passive' ? '0' : '1';
      const guid = '94d3a615-a899-4ac5-ae2b-e4d8f634367f';
      await execFileAsync('powercfg.exe', ['/setacvalueindex', 'SCHEME_CURRENT', 'SUB_PROCESSOR', guid, val]);
      await execFileAsync('powercfg.exe', ['/setdcvalueindex', 'SCHEME_CURRENT', 'SUB_PROCESSOR', guid, val]);
      await execFileAsync('powercfg.exe', ['/setactive', 'SCHEME_CURRENT']);
      coolingPolicy = policy === 'passive' ? 'passive' : 'active';
      return sendJson(res, 200, {
        ok: true,
        coolingPolicy,
        message: `Windows Cooling Policy set to ${coolingPolicy === 'active' ? 'Active (ramp fan first)' : 'Passive (quiet CPU throttle first)'}`
      });
    }

    const nbfc = findNbfcPath();
    if (!nbfc) {
      return sendJson(res, 409, {
        ok: false,
        requiresDriver: true,
        message: 'Direct fan speed control requires NoteBook FanControl (NBFC) for Embedded Controller access.'
      });
    }

    if (action === 'auto') {
      await execFileAsync(nbfc, ['set', '-a']);
      latestSensor.fan.autoMode = true;
      latestSensor.fan.targetPct = null;
      return sendJson(res, 200, { ok: true, mode: 'auto', message: 'Fan returned to automatic EC control' });
    }

    if (action === 'manual' || action === 'boost') {
      const target = action === 'boost' ? 100 : Math.max(0, Math.min(100, Math.round(Number(speedPct) || 0)));
      await execFileAsync(nbfc, ['set', '-s', String(target)]);
      latestSensor.fan.autoMode = false;
      latestSensor.fan.targetPct = target;
      return sendJson(res, 200, { ok: true, mode: action, speedPct: target, message: `Fan target set to ${target}%` });
    }

    return sendJson(res, 400, { ok: false, message: 'Unsupported fan control action' });
  } catch (err) {
    return sendJson(res, 500, { ok: false, message: err.message || 'Fan control command failed' });
  }
}

const server = http.createServer((req, res) => {
  const reqUrl = new URL(req.url || '/', `http://${HOST}:${PORT}`);
  const pathname = reqUrl.pathname;

  if (pathname === '/api/fan/control' && req.method === 'POST') {
    return void handleFanControl(req, res);
  }

  if (pathname === '/api/system') {
    return sendJson(res, 200, {
      ...systemInfo,
      uptimeSec: Math.floor(os.uptime())
    });
  }

  if (pathname === '/api/metrics') {
    return sendJson(res, 200, latestSnapshot);
  }

  if (pathname === '/api/history') {
    return sendJson(res, 200, { history });
  }

  if (pathname === '/api/stream') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive'
    });

    res.write(`event: system\ndata: ${JSON.stringify(systemInfo)}\n\n`);
    res.write(`event: history\ndata: ${JSON.stringify(history)}\n\n`);
    res.write(`event: metrics\ndata: ${JSON.stringify(latestSnapshot)}\n\n`);

    sseClients.add(res);
    req.on('close', () => {
      sseClients.delete(res);
    });
    return;
  }

  // Static files
  let filePath = path.join(PUBLIC_DIR, pathname === '/' ? 'index.html' : pathname);
  filePath = path.normalize(filePath);
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  fs.readFile(filePath, (err, content) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache'
    });
    res.end(content);
  });
});

startSensorWorker();

server.listen(PORT, HOST, () => {
  console.log(`SysPulse Monitor running at http://${HOST}:${PORT}`);
});

function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(metricsTimer);
  for (const res of sseClients) {
    try { res.end(); } catch {}
  }
  sseClients.clear();
  if (sensorProc && !sensorProc.killed) {
    try { sensorProc.kill(); } catch {}
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
