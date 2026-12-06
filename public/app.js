(() => {
  const RING_CIRCUMFERENCE = 2 * Math.PI * 48; // ~301.59
  const ARC_LENGTH = 220;

  const state = {
    unit: localStorage.getItem('syspulse_unit') || 'C',
    theme: localStorage.getItem('syspulse_theme') || 'dark',
    rateMs: 1000,
    paused: false,
    lastRenderTs: 0,
    system: null,
    latest: null,
    history: [],
    cpuTempStats: { min: null, max: null, sum: 0, count: 0 },
    visibleSeries: {
      cpuTemp: true,
      cpuUsage: true,
      gpuUsage: true,
      ramUsage: true,
      ssdTemp: true
    },
    thresholds: JSON.parse(localStorage.getItem('syspulse_thresholds') || '{"cpuTemp":80,"ramUsage":85,"ssdTemp":60}'),
    hoverIdx: null,
    policyLockUntil: 0
  };

  const $ = (id) => document.getElementById(id);

  // Apply saved theme
  function applyTheme() {
    document.documentElement.setAttribute('data-theme', state.theme);
    $('themeIcon').textContent = state.theme === 'dark' ? 'Light' : 'Dark';
    drawAllCharts();
  }

  function formatTempValue(tempC) {
    if (tempC === null || tempC === undefined || Number.isNaN(tempC)) return '--';
    const val = state.unit === 'F' ? (tempC * 9) / 5 + 32 : tempC;
    return val.toFixed(1);
  }

  function formatTempWithUnit(tempC) {
    if (tempC === null || tempC === undefined || Number.isNaN(tempC)) return '--';
    return `${formatTempValue(tempC)}°${state.unit}`;
  }

  function tempTone(tempC, warmAt = 70, hotAt = 82) {
    if (tempC === null || tempC === undefined) return { cls: 'neutral', color: '#64748b', label: 'Unavailable' };
    if (tempC < 52) return { cls: 'cool', color: '#38bdf8', label: 'Cool' };
    if (tempC < warmAt) return { cls: 'good', color: '#10b981', label: 'Optimal' };
    if (tempC < hotAt) return { cls: 'warm', color: '#f59e0b', label: 'Warm' };
    return { cls: 'hot', color: '#f43f5e', label: 'Hot' };
  }

  function formatUptime(sec) {
    if (!Number.isFinite(sec)) return '--';
    const d = Math.floor(sec / 86400);
    const h = Math.floor((sec % 86400) / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const parts = [];
    if (d > 0) parts.push(`${d}d`);
    parts.push(`${h}h`, `${m}m`);
    return parts.join(' ');
  }

  function setRing(el, pct) {
    const clamped = Math.max(0, Math.min(100, Number(pct) || 0));
    const offset = RING_CIRCUMFERENCE * (1 - clamped / 100);
    el.style.strokeDashoffset = offset.toFixed(2);
  }

  function setArc(el, val, minVal, maxVal, color) {
    if (val === null || val === undefined || Number.isNaN(val)) {
      el.style.strokeDashoffset = String(ARC_LENGTH);
      el.style.stroke = '#64748b';
      return;
    }
    const ratio = Math.max(0, Math.min(1, (val - minVal) / (maxVal - minVal)));
    el.style.strokeDashoffset = (ARC_LENGTH * (1 - ratio)).toFixed(2);
    el.style.stroke = color;
  }

  function renderSecondaryGpus() {
    const sys = state.system;
    if (!sys || !Array.isArray(sys.gpus) || sys.gpus.length <= 1) {
      $('secondaryGpus').textContent = '';
      return;
    }
    const primaryName = (state.latest?.gpu?.name || '').toLowerCase();
    const others = sys.gpus
      .map((g) => g.name)
      .filter((name) => name && name.toLowerCase() !== primaryName);
    $('secondaryGpus').textContent = others.length > 0 ? `Also detected: ${others.join(', ')}` : '';
  }

  function renderSystemInfo(sys) {
    state.system = sys;
    const osClean = (sys.os || 'Windows').replace(/Microsoft\s+/i, '');
    $('systemSubtitle').textContent = `${sys.hostname || 'Local PC'} · ${osClean}`;

    const adminBadge = $('adminBadge');
    if (sys.isAdmin) {
      adminBadge.classList.add('elevated');
      $('adminBadgeText').textContent = 'Admin Active';
    } else {
      adminBadge.classList.remove('elevated');
      $('adminBadgeText').textContent = 'Standard Mode';
    }

    if (sys.cpu?.name) {
      $('cpuModelName').textContent = sys.cpu.name;
    }
    if (sys.cpu?.cores || sys.cpu?.threads) {
      $('cpuCoreCount').textContent = `${sys.cpu.cores || '?'}C / ${sys.cpu.threads || '?'}T`;
    }
    if (sys.memory?.speedMhz) {
      $('ramSpecBadge').textContent = `${sys.memory.speedMhz} MHz`;
    } else {
      $('ramSpecBadge').textContent = 'DDR RAM';
    }
    if (sys.memory?.slotsUsed) {
      $('ramSlotsText').textContent = `${sys.memory.slotsUsed} memory module${sys.memory.slotsUsed === 1 ? '' : 's'}`;
    }

    if (sys.device?.model || sys.device?.board) {
      const label = [sys.device.model, sys.device.board].filter(Boolean).join(' · ');
      $('fanDeviceTag').textContent = label;
    }

    renderSecondaryGpus();
  }

  function renderMetrics(data) {
    state.latest = data;

    // 1. CPU Temperature
    const cTemp = data.cpu?.tempC;
    const cTone = tempTone(cTemp, 70, state.thresholds.cpuTemp);
    $('cpuTempValue').textContent = formatTempValue(cTemp);
    $('cpuTempUnit').textContent = `°${state.unit}`;
    setArc($('cpuTempArc'), cTemp, 20, 100, cTone.color);

    const cBadge = $('cpuTempStatus');
    cBadge.textContent = cTemp !== null ? cTone.label : 'No Sensor';
    cBadge.className = `status-badge ${cTone.cls}`;

    if (cTemp !== null && cTemp !== undefined) {
      const st = state.cpuTempStats;
      st.min = st.min === null ? cTemp : Math.min(st.min, cTemp);
      st.max = st.max === null ? cTemp : Math.max(st.max, cTemp);
      st.sum += cTemp;
      st.count += 1;
      $('cpuTempMin').textContent = formatTempWithUnit(st.min);
      $('cpuTempAvg').textContent = formatTempWithUnit(st.sum / st.count);
      $('cpuTempMax').textContent = formatTempWithUnit(st.max);
    }

    $('cpuTempSource').textContent = `Source: ${data.cpu?.tempSource || 'Unavailable'}`;
    const zoneName = data.cpu?.zones?.[0]?.name || '';
    $('cpuTempZone').textContent = zoneName ? zoneName.replace(/^\\+/, '') : '';
    $('cardCpuTemp').classList.toggle('alert-hot', cTemp !== null && cTemp >= state.thresholds.cpuTemp);

    // 2. CPU Usage
    const cpuPct = data.cpu?.usagePct ?? 0;
    $('cpuUsageValue').textContent = cpuPct.toFixed(0);
    setRing($('cpuUsageRing'), cpuPct);
    const ghz = data.cpu?.speedMhz ? (data.cpu.speedMhz / 1000).toFixed(2) : '--';
    $('cpuClockBadge').textContent = `${ghz} GHz`;

    const coresEl = $('cpuCoreBars');
    const cores = data.cpu?.cores || [];
    if (coresEl.children.length !== cores.length) {
      coresEl.innerHTML = cores
        .map(
          (c) => `
          <div class="core-row">
            <span class="core-name">C${c.id}</span>
            <div class="progress-track"><div class="progress-fill" data-core="${c.id}" style="width:0%"></div></div>
            <span class="core-pct" data-core-pct="${c.id}">0%</span>
          </div>`
        )
        .join('');
    }
    cores.forEach((c) => {
      const bar = coresEl.querySelector(`[data-core="${c.id}"]`);
      const txt = coresEl.querySelector(`[data-core-pct="${c.id}"]`);
      if (bar) bar.style.width = `${Math.min(100, c.usagePct)}%`;
      if (txt) txt.textContent = `${c.usagePct.toFixed(0)}%`;
    });

    // 3. GPU Telemetry
    const gpu = data.gpu || {};
    const gpuPct = gpu.usagePct;
    $('gpuUsageValue').textContent = gpuPct !== null && gpuPct !== undefined ? gpuPct.toFixed(0) : '--';
    setRing($('gpuUsageRing'), gpuPct || 0);
    $('gpuModelName').textContent = gpu.name || 'No discrete GPU detected';
    renderSecondaryGpus();
    $('gpuPstateBadge').textContent = gpu.pstate || 'Active';
    $('gpuSource').textContent = gpu.source || '--';

    if (gpu.tempC !== null && gpu.tempC !== undefined) {
      $('gpuTempValue').textContent = formatTempWithUnit(gpu.tempC);
    } else if (gpu.tempStatus === 'idle_or_unsupported') {
      $('gpuTempValue').textContent = 'Idle / 0°C';
    } else {
      $('gpuTempValue').textContent = 'N/A';
    }

    if (gpu.vramTotalMb) {
      const usedMb = gpu.vramUsedMb || 0;
      const vramPct = Math.min(100, (usedMb / gpu.vramTotalMb) * 100);
      $('gpuVramText').textContent = `${usedMb} / ${gpu.vramTotalMb} MiB`;
      $('gpuVramBar').style.width = `${vramPct.toFixed(1)}%`;
    } else {
      $('gpuVramText').textContent = 'Shared / N/A';
      $('gpuVramBar').style.width = '0%';
    }

    // 4. RAM Usage
    const mem = data.memory || {};
    const ramPct = mem.usedPct ?? 0;
    $('ramUsagePct').textContent = ramPct.toFixed(0);
    setRing($('ramUsageRing'), ramPct);
    $('ramUsedGb').textContent = `${(mem.usedGb ?? 0).toFixed(2)} GB`;
    $('ramTotalGb').textContent = `${(mem.totalGb ?? 0).toFixed(1)} GB`;
    $('ramUsageBar').style.width = `${Math.min(100, ramPct)}%`;
    $('ramUsedMb').textContent = `${Math.round((mem.usedBytes || 0) / (1024 * 1024)).toLocaleString()} MB used`;
    $('cardRamUsage').classList.toggle('alert-hot', ramPct >= state.thresholds.ramUsage);

    // 5. Memory Free
    const freeGb = mem.freeGb ?? 0;
    const freePct = mem.freePct ?? 0;
    $('memFreeGb').textContent = `${freeGb.toFixed(2)} GB`;
    $('memFreeMb').textContent = `${(mem.freeMb ?? 0).toLocaleString()} MB available`;
    $('memFreePctBadge').textContent = `${freePct.toFixed(0)}% free`;
    $('memFreeRingPct').textContent = `${freePct.toFixed(0)}%`;
    setRing($('memFreeRing'), freePct);
    $('memFreePill').textContent = `${freeGb.toFixed(2)} GB`;
    $('memUsedPill').textContent = `${(mem.usedGb ?? 0).toFixed(2)} GB`;
    $('memTotalFooter').textContent = `Total ${(mem.totalGb ?? 0).toFixed(2)} GB`;

    // 6. SSD Temperature & Storage
    const st = data.storage || {};
    const ssdTemp = st.tempC;
    const ssdTone = tempTone(ssdTemp, 50, state.thresholds.ssdTemp);
    $('ssdTempValue').textContent = formatTempValue(ssdTemp);
    $('ssdTempUnit').textContent = `°${state.unit}`;
    setArc($('ssdTempArc'), ssdTemp, 15, 85, ssdTone.color);

    const ssdBadge = $('ssdStatusBadge');
    if (ssdTemp !== null && ssdTemp !== undefined) {
      ssdBadge.textContent = ssdTone.label;
      ssdBadge.className = `status-badge ${ssdTone.cls}`;
      $('ssdAdminHint').classList.add('hidden');
    } else if (!data.isAdmin) {
      ssdBadge.textContent = 'Admin Needed';
      ssdBadge.className = 'status-badge warm';
      $('ssdAdminHint').classList.remove('hidden');
    } else {
      ssdBadge.textContent = 'No Sensor';
      ssdBadge.className = 'status-badge neutral';
      $('ssdAdminHint').classList.add('hidden');
    }

    $('ssdActivePct').textContent = `${(st.activePct ?? 0).toFixed(0)}%`;
    $('ssdReadMbps').textContent = `${(st.readMbps ?? 0).toFixed(1)} MB/s`;
    $('ssdWriteMbps').textContent = `${(st.writeMbps ?? 0).toFixed(1)} MB/s`;
    $('ssdModelName').textContent = `${st.model || 'Primary SSD'} (${st.mediaType || 'SSD'})`;
    $('ssdTempSource').textContent = st.tempSource || '--';
    $('cardSsd').classList.toggle('alert-hot', ssdTemp !== null && ssdTemp >= state.thresholds.ssdTemp);

    // Volumes
    const volEl = $('volumeList');
    const vols = st.volumes || [];
    volEl.innerHTML = vols
      .slice(0, 2)
      .map(
        (v) => `
        <div class="volume-item">
          <div class="volume-head">
            <span>${v.drive} ${v.label || 'Local Disk'}</span>
            <span>${v.freeGb} GB free / ${v.sizeGb} GB</span>
          </div>
          <div class="progress-track">
            <div class="progress-fill emerald" style="width:${Math.min(100, v.usedPct)}%"></div>
          </div>
        </div>`
      )
      .join('');

    $('footerUptime').textContent = `System uptime: ${formatUptime(data.uptimeSec)}`;

    // 7. Fan RPM & Control
    const fan = data.fan || {};
    const rpm = fan.rpm;
    const pct = fan.speedPct;

    $('fanRpmValue').textContent = rpm !== null && rpm !== undefined ? Math.round(rpm).toLocaleString() : '--';
    $('fanPctBadge').textContent = pct !== null && pct !== undefined ? `Duty: ${Number(pct).toFixed(0)}%` : 'Duty: --%';
    $('fanBackendText').textContent = `Source: ${fan.backend || 'Unavailable'}`;

    // Scale blade spin speed dynamically based on RPM or duty %
    const bladeSvg = $('fanBladeSvg');
    if (rpm && rpm > 0) {
      const dur = Math.max(0.28, Math.min(3.5, 2200 / rpm));
      bladeSvg.style.setProperty('--fan-spin-dur', `${dur.toFixed(2)}s`);
    } else if (pct && pct > 0) {
      const dur = Math.max(0.32, 3.2 - (pct / 100) * 2.8);
      bladeSvg.style.setProperty('--fan-spin-dur', `${dur.toFixed(2)}s`);
    } else {
      bladeSvg.style.setProperty('--fan-spin-dur', '6s');
    }

    const fanBadge = $('fanModeBadge');
    if (fan.controllable) {
      if (fan.autoMode) {
        fanBadge.textContent = 'Auto (EC)';
        fanBadge.className = 'status-badge good';
      } else if ((fan.targetPct ?? pct) >= 99) {
        fanBadge.textContent = 'Max Boost';
        fanBadge.className = 'status-badge warm';
      } else {
        fanBadge.textContent = `Manual ${fan.targetPct ?? pct ?? '--'}%`;
        fanBadge.className = 'status-badge cool';
      }
      $('fanDriverHint').classList.add('hidden');
    } else if (rpm !== null || pct !== null) {
      fanBadge.textContent = 'Monitor Only';
      fanBadge.className = 'status-badge cool';
      $('fanDriverHint').classList.remove('hidden');
      $('fanDriverHintText').textContent = 'Live fan reading active. Install NoteBook FanControl (NBFC) to unlock manual speed control.';
    } else {
      fanBadge.textContent = 'EC Driver Needed';
      fanBadge.className = 'status-badge warm';
      $('fanDriverHint').classList.remove('hidden');
    }

    // Sync Windows cooling policy buttons (skip while a user click is in flight)
    if (Date.now() > state.policyLockUntil) {
      const pol = fan.coolingPolicy || 'active';
      $('policyActiveBtn').classList.toggle('active', pol === 'active');
      $('policyPassiveBtn').classList.toggle('active', pol === 'passive');
    }
  }

  // Mini Sparkline Renderer
  function drawSparkline(canvasId, values, color, minV = 0, maxV = 100) {
    const canvas = $(canvasId);
    if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    canvas.width = Math.round(rect.width * dpr);
    canvas.height = Math.round(rect.height * dpr);

    const ctx = canvas.getContext('2d');
    ctx.scale(dpr, dpr);
    const w = rect.width;
    const h = rect.height;
    ctx.clearRect(0, 0, w, h);

    const pts = values.filter((v) => v !== null && v !== undefined && !Number.isNaN(v));
    if (pts.length < 2) return;

    const span = Math.max(1, maxV - minV);
    const step = w / Math.max(1, pts.length - 1);

    ctx.beginPath();
    pts.forEach((v, idx) => {
      const x = idx * step;
      const y = h - 4 - ((Math.max(minV, Math.min(maxV, v)) - minV) / span) * (h - 8);
      if (idx === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });

    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.lineJoin = 'round';
    ctx.stroke();

    ctx.lineTo(w, h);
    ctx.lineTo(0, h);
    ctx.closePath();
    const grad = ctx.createLinearGradient(0, 0, 0, h);
    grad.addColorStop(0, `${color}44`);
    grad.addColorStop(1, `${color}00`);
    ctx.fillStyle = grad;
    ctx.fill();
  }

  // Main Timeline Chart Renderer
  const SERIES_DEF = [
    { key: 'cpuTemp', label: 'CPU Temp', color: '#f43f5e', unit: '°C' },
    { key: 'cpuUsage', label: 'CPU Usage', color: '#38bdf8', unit: '%' },
    { key: 'gpuUsage', label: 'GPU Usage', color: '#a78bfa', unit: '%' },
    { key: 'ramUsage', label: 'RAM Usage', color: '#f59e0b', unit: '%' },
    { key: 'ssdTemp', label: 'SSD Temp', color: '#10b981', unit: '°C' }
  ];

  function drawTimeline() {
    const canvas = $('timelineCanvas');
    const wrap = $('timelineWrap');
    if (!canvas || !wrap) return;

    const dpr = window.devicePixelRatio || 1;
    const rect = wrap.getBoundingClientRect();
    if (!rect.width || !rect.height) return;

    canvas.width = Math.round(rect.width * dpr);
    canvas.height = Math.round(rect.height * dpr);
    const ctx = canvas.getContext('2d');
    ctx.scale(dpr, dpr);

    const w = rect.width;
    const h = rect.height;
    const pad = { top: 18, right: 18, bottom: 26, left: 40 };
    const plotW = w - pad.left - pad.right;
    const plotH = h - pad.top - pad.bottom;

    ctx.clearRect(0, 0, w, h);

    const isLight = state.theme === 'light';
    const gridColor = isLight ? 'rgba(15, 23, 42, 0.08)' : 'rgba(148, 163, 184, 0.1)';
    const labelColor = isLight ? '#64748b' : '#94a3b8';

    // Horizontal gridlines 0..100
    ctx.font = '11px Consolas, monospace';
    ctx.fillStyle = labelColor;
    ctx.strokeStyle = gridColor;
    ctx.lineWidth = 1;

    for (let v = 0; v <= 100; v += 25) {
      const y = pad.top + plotH * (1 - v / 100);
      ctx.beginPath();
      ctx.moveTo(pad.left, y);
      ctx.lineTo(pad.left + plotW, y);
      ctx.stroke();
      ctx.fillText(String(v), 10, y + 4);
    }

    const hist = state.history;
    if (hist.length < 2) return;

    const xAt = (i) => pad.left + (i / (hist.length - 1)) * plotW;
    const yAt = (val) => pad.top + plotH * (1 - Math.max(0, Math.min(100, val)) / 100);

    // Draw each visible series
    for (const s of SERIES_DEF) {
      if (!state.visibleSeries[s.key]) continue;
      ctx.beginPath();
      let started = false;
      hist.forEach((pt, idx) => {
        const val = pt[s.key];
        if (val === null || val === undefined || Number.isNaN(val)) {
          started = false;
          return;
        }
        const x = xAt(idx);
        const y = yAt(val);
        if (!started) {
          ctx.moveTo(x, y);
          started = true;
        } else {
          ctx.lineTo(x, y);
        }
      });
      ctx.strokeStyle = s.color;
      ctx.lineWidth = 2.1;
      ctx.lineJoin = 'round';
      ctx.stroke();
    }

    // X-axis time ticks
    const tickCount = 5;
    ctx.fillStyle = labelColor;
    for (let t = 0; t < tickCount; t++) {
      const idx = Math.round((t / (tickCount - 1)) * (hist.length - 1));
      const ts = hist[idx]?.ts;
      if (!ts) continue;
      const dt = new Date(ts);
      const label = dt.toTimeString().slice(0, 8);
      const x = xAt(idx);
      ctx.fillText(label, Math.max(pad.left, Math.min(w - 58, x - 24)), h - 8);
    }

    // Hover crosshair
    if (state.hoverIdx !== null && hist[state.hoverIdx]) {
      const hx = xAt(state.hoverIdx);
      ctx.beginPath();
      ctx.moveTo(hx, pad.top);
      ctx.lineTo(hx, pad.top + plotH);
      ctx.strokeStyle = isLight ? 'rgba(15, 23, 42, 0.28)' : 'rgba(248, 250, 252, 0.3)';
      ctx.setLineDash([4, 4]);
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.setLineDash([]);

      for (const s of SERIES_DEF) {
        if (!state.visibleSeries[s.key]) continue;
        const val = hist[state.hoverIdx][s.key];
        if (val === null || val === undefined) continue;
        ctx.beginPath();
        ctx.arc(hx, yAt(val), 4, 0, Math.PI * 2);
        ctx.fillStyle = s.color;
        ctx.fill();
      }
    }
  }

  function drawAllCharts() {
    const recent = state.history.slice(-45);
    drawSparkline('sparkCpuTemp', recent.map((p) => p.cpuTemp), '#f43f5e', 20, 100);
    drawSparkline('sparkRamUsage', recent.map((p) => p.ramUsage), '#f59e0b', 0, 100);
    const totalMem = state.latest?.memory?.totalGb || 16;
    drawSparkline('sparkMemFree', recent.map((p) => p.memFreeGb), '#10b981', 0, totalMem);
    drawTimeline();
  }

  // Hover tooltip on timeline
  const wrapEl = $('timelineWrap');
  const tooltipEl = $('chartTooltip');

  wrapEl.addEventListener('mousemove', (e) => {
    const hist = state.history;
    if (hist.length < 2) return;
    const rect = wrapEl.getBoundingClientRect();
    const padLeft = 40;
    const padRight = 18;
    const relX = e.clientX - rect.left - padLeft;
    const plotW = rect.width - padLeft - padRight;
    const ratio = Math.max(0, Math.min(1, relX / plotW));
    const idx = Math.round(ratio * (hist.length - 1));
    state.hoverIdx = idx;

    const pt = hist[idx];
    if (!pt) return;

    const timeStr = new Date(pt.ts).toTimeString().slice(0, 8);
    const rows = SERIES_DEF.filter((s) => state.visibleSeries[s.key]).map((s) => {
      const raw = pt[s.key];
      let text = '--';
      if (raw !== null && raw !== undefined) {
        text = s.unit === '°C' ? formatTempWithUnit(raw) : `${Number(raw).toFixed(1)}%`;
      }
      return `<div class="tooltip-row"><span><span style="color:${s.color}">●</span> ${s.label}</span><strong>${text}</strong></div>`;
    });

    tooltipEl.innerHTML = `<div class="tooltip-time">${timeStr}</div>${rows.join('')}`;
    tooltipEl.classList.remove('hidden');

    const tipX = e.clientX - rect.left + 16;
    const maxLeft = rect.width - 195;
    tooltipEl.style.left = `${Math.max(12, Math.min(maxLeft, tipX))}px`;
    drawTimeline();
  });

  wrapEl.addEventListener('mouseleave', () => {
    state.hoverIdx = null;
    tooltipEl.classList.add('hidden');
    drawTimeline();
  });

  // Connect SSE stream
  let evtSource = null;

  function connectStream() {
    if (evtSource) evtSource.close();
    evtSource = new EventSource('/api/stream');

    evtSource.addEventListener('open', () => {
      if (!state.paused) {
        $('liveBadge').className = 'live-pill';
        $('liveText').textContent = 'Live';
      }
    });

    evtSource.addEventListener('system', (ev) => {
      try {
        renderSystemInfo(JSON.parse(ev.data));
      } catch {}
    });

    evtSource.addEventListener('history', (ev) => {
      try {
        const list = JSON.parse(ev.data);
        if (Array.isArray(list)) {
          state.history = list;
          drawAllCharts();
        }
      } catch {}
    });

    evtSource.addEventListener('metrics', (ev) => {
      if (state.paused) return;
      try {
        const data = JSON.parse(ev.data);
        const now = Date.now();
        state.history.push({
          ts: data.ts,
          cpuUsage: data.cpu?.usagePct ?? null,
          cpuTemp: data.cpu?.tempC ?? null,
          gpuUsage: data.gpu?.usagePct ?? null,
          gpuTemp: data.gpu?.tempC ?? null,
          ramUsage: data.memory?.usedPct ?? null,
          memFreeGb: data.memory?.freeGb ?? null,
          ssdTemp: data.storage?.tempC ?? null
        });
        if (state.history.length > 120) state.history.shift();

        if (now - state.lastRenderTs >= state.rateMs - 150) {
          state.lastRenderTs = now;
          renderMetrics(data);
          drawAllCharts();
        }
      } catch {}
    });

    evtSource.onerror = () => {
      $('liveBadge').className = 'live-pill offline';
      $('liveText').textContent = 'Reconnecting';
    };
  }

  // Controls
  document.querySelectorAll('.seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.seg-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      state.rateMs = Number(btn.dataset.rate) || 1000;
    });
  });

  $('unitToggle').textContent = `°${state.unit}`;
  $('unitToggle').addEventListener('click', () => {
    state.unit = state.unit === 'C' ? 'F' : 'C';
    localStorage.setItem('syspulse_unit', state.unit);
    $('unitToggle').textContent = `°${state.unit}`;
    if (state.latest) renderMetrics(state.latest);
  });

  $('pauseBtn').addEventListener('click', () => {
    state.paused = !state.paused;
    $('pauseBtn').textContent = state.paused ? 'Resume' : 'Pause';
    $('liveBadge').className = state.paused ? 'live-pill paused' : 'live-pill';
    $('liveText').textContent = state.paused ? 'Paused' : 'Live';
  });

  $('themeToggle').addEventListener('click', () => {
    state.theme = state.theme === 'dark' ? 'light' : 'dark';
    localStorage.setItem('syspulse_theme', state.theme);
    applyTheme();
  });

  document.querySelectorAll('.series-pill').forEach((pill) => {
    pill.addEventListener('click', () => {
      const key = pill.dataset.series;
      state.visibleSeries[key] = !state.visibleSeries[key];
      pill.classList.toggle('active', state.visibleSeries[key]);
      drawTimeline();
    });
  });

  // Alerts modal
  function openAlertsModal() {
    $('thCpuTemp').value = state.thresholds.cpuTemp;
    $('thRamUsage').value = state.thresholds.ramUsage;
    $('thSsdTemp').value = state.thresholds.ssdTemp;
    $('alertsModal').classList.remove('hidden');
  }

  $('alertsBtn').addEventListener('click', openAlertsModal);
  $('closeAlertsModal').addEventListener('click', () => $('alertsModal').classList.add('hidden'));
  $('resetAlertsBtn').addEventListener('click', () => {
    $('thCpuTemp').value = 80;
    $('thRamUsage').value = 85;
    $('thSsdTemp').value = 60;
  });
  $('saveAlertsBtn').addEventListener('click', () => {
    state.thresholds = {
      cpuTemp: Number($('thCpuTemp').value) || 80,
      ramUsage: Number($('thRamUsage').value) || 85,
      ssdTemp: Number($('thSsdTemp').value) || 60
    };
    localStorage.setItem('syspulse_thresholds', JSON.stringify(state.thresholds));
    $('alertsModal').classList.add('hidden');
    if (state.latest) renderMetrics(state.latest);
  });

  // Admin Help modal
  $('openAdminHelp').addEventListener('click', () => $('adminModal').classList.remove('hidden'));
  $('adminBadge').addEventListener('click', () => $('adminModal').classList.remove('hidden'));
  $('closeAdminModal').addEventListener('click', () => $('adminModal').classList.add('hidden'));
  $('okAdminModal').addEventListener('click', () => $('adminModal').classList.add('hidden'));

  // Fan Control interactions
  const fanFeedbackEl = $('fanFeedback');
  function showFanFeedback(msg, isWarn = false) {
    fanFeedbackEl.textContent = msg;
    fanFeedbackEl.classList.toggle('warn', isWarn);
  }

  async function sendFanControl(payload) {
    try {
      const res = await fetch('/api/fan/control', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const json = await res.json();
      if (res.ok && json.ok) {
        showFanFeedback(json.message || 'Applied', false);
      } else {
        showFanFeedback(json.message || 'Fan control unavailable', true);
        if (json.requiresDriver) {
          $('fanModal').classList.remove('hidden');
        }
      }
    } catch {
      showFanFeedback('Could not reach local server', true);
    }
  }

  const sliderEl = $('fanSpeedSlider');
  sliderEl.addEventListener('input', () => {
    $('fanSliderVal').textContent = `${sliderEl.value}%`;
  });

  function setFanModeActive(mode) {
    document.querySelectorAll('[data-fan-mode]').forEach((b) => {
      b.classList.toggle('active', b.dataset.fanMode === mode);
    });
  }

  $('fanAutoBtn').addEventListener('click', () => {
    setFanModeActive('auto');
    sendFanControl({ action: 'auto' });
  });

  $('fanManualBtn').addEventListener('click', () => {
    setFanModeActive('manual');
    sendFanControl({ action: 'manual', speedPct: Number(sliderEl.value) });
  });

  $('fanBoostBtn').addEventListener('click', () => {
    setFanModeActive('boost');
    sliderEl.value = '100';
    $('fanSliderVal').textContent = '100%';
    sendFanControl({ action: 'boost', speedPct: 100 });
  });

  $('applyFanBtn').addEventListener('click', () => {
    setFanModeActive('manual');
    sendFanControl({ action: 'manual', speedPct: Number(sliderEl.value) });
  });

  document.querySelectorAll('.preset-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      const sp = Number(chip.dataset.speed);
      sliderEl.value = String(sp);
      $('fanSliderVal').textContent = `${sp}%`;
      setFanModeActive(sp === 100 ? 'boost' : 'manual');
      sendFanControl({ action: sp === 100 ? 'boost' : 'manual', speedPct: sp });
    });
  });

  document.querySelectorAll('[data-policy]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const pol = btn.dataset.policy;
      state.policyLockUntil = Date.now() + 2500;
      $('policyActiveBtn').classList.toggle('active', pol === 'active');
      $('policyPassiveBtn').classList.toggle('active', pol === 'passive');
      sendFanControl({ action: 'cooling_policy', policy: pol });
    });
  });

  $('openFanHelp').addEventListener('click', () => $('fanModal').classList.remove('hidden'));
  $('closeFanModal').addEventListener('click', () => $('fanModal').classList.add('hidden'));
  $('okFanModal').addEventListener('click', () => $('fanModal').classList.add('hidden'));

  window.addEventListener('resize', () => drawAllCharts());

  applyTheme();
  connectStream();
})();
