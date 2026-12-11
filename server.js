const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { spawn } = require('child_process');

const PORT = process.env.PORT || 3456;
const DASHBOARD_PASSWORD = process.env.DASHBOARD_PASSWORD || '';
const ROOT_DIR = __dirname;
const VIDEOS_DIR = path.join(ROOT_DIR, 'videos');
const DATA_DIR = path.join(ROOT_DIR, 'data');
const PREPARED_DIR = path.join(DATA_DIR, 'prepared');
const STREAMS_FILE = path.join(DATA_DIR, 'streams.json');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');

fs.mkdirSync(VIDEOS_DIR, { recursive: true });
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(PREPARED_DIR, { recursive: true });

const app = express();
app.use(express.json());

// Optional Basic Auth when DASHBOARD_PASSWORD is set (recommended for public VPS)
if (DASHBOARD_PASSWORD) {
  app.use((req, res, next) => {
    const auth = req.headers.authorization || '';
    if (auth.startsWith('Basic ')) {
      const decoded = Buffer.from(auth.slice(6), 'base64').toString('utf8');
      const idx = decoded.indexOf(':');
      const pass = idx >= 0 ? decoded.slice(idx + 1) : '';
      const a = Buffer.from(pass);
      const b = Buffer.from(DASHBOARD_PASSWORD);
      if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
        return next();
      }
    }
    res.setHeader('WWW-Authenticate', 'Basic realm="PulseStream Studio"');
    return res.status(401).send('Authentication required');
  });
}

app.use(express.static(PUBLIC_DIR));

const ALLOWED_VIDEO_EXTS = new Set(['.mp4', '.mkv', '.mov', '.flv', '.webm', '.avi']);

function sanitizeFilename(name) {
  const base = path.basename(name).replace(/[^a-zA-Z0-9._-]/g, '_');
  return base || `video_${Date.now()}.mp4`;
}

function resolveVideoPath(filename) {
  const safeName = path.basename(filename);
  const fullPath = path.resolve(VIDEOS_DIR, safeName);
  if (!fullPath.startsWith(path.resolve(VIDEOS_DIR) + path.sep)) {
    return null;
  }
  return fullPath;
}

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, VIDEOS_DIR),
  filename: (_req, file, cb) => {
    const safe = sanitizeFilename(file.originalname);
    const target = path.join(VIDEOS_DIR, safe);
    if (fs.existsSync(target)) {
      const ext = path.extname(safe);
      const stem = path.basename(safe, ext);
      cb(null, `${stem}_${Date.now()}${ext}`);
    } else {
      cb(null, safe);
    }
  },
});

const upload = multer({
  storage,
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (!ALLOWED_VIDEO_EXTS.has(ext)) {
      return cb(new Error(`Unsupported file type: ${ext}`));
    }
    cb(null, true);
  },
});

// Runtime state for active/saved stream slots
const streams = new Map();

function loadSavedSlots() {
  if (!fs.existsSync(STREAMS_FILE)) return;
  try {
    const raw = JSON.parse(fs.readFileSync(STREAMS_FILE, 'utf8'));
    if (Array.isArray(raw)) {
      for (const item of raw) {
        streams.set(item.id, {
          ...item,
          status: 'stopped',
          startedAt: null,
          pid: null,
          stats: {},
          logs: [],
          lastError: null,
          _proc: null,
          _manualStop: false,
          _reconnectTimer: null,
        });
      }
    }
  } catch {
    // Ignore corrupt saved file on startup
  }
}

function saveSlots() {
  const serializable = Array.from(streams.values()).map((s) => ({
    id: s.id,
    name: s.name,
    videoFile: s.videoFile,
    rtmpUrl: s.rtmpUrl,
    streamKey: s.streamKey,
    mode: s.mode,
    profile: s.profile,
    bitrate: s.bitrate,
    loop: s.loop,
    autoReconnect: s.autoReconnect,
  }));
  fs.writeFileSync(STREAMS_FILE, JSON.stringify(serializable, null, 2));
}

function maskKey(key) {
  if (!key) return '';
  if (key.length <= 4) return '••••';
  return '••••••••' + key.slice(-4);
}

function redactSecret(text, secret) {
  if (!secret || !text) return text;
  return text.split(secret).join('***STREAM_KEY***');
}

function pushLog(slot, line) {
  const clean = redactSecret(line.trim(), slot.streamKey);
  if (!clean) return;
  const timestamp = new Date().toLocaleTimeString();
  slot.logs.push(`[${timestamp}] ${clean}`);
  if (slot.logs.length > 80) {
    slot.logs.shift();
  }
}

function parseFfmpegProgress(slot, line) {
  // Example: frame= 123 fps=30.0 q=-1.0 size= 4567kB time=00:00:41.00 bitrate= 912.3kbits/s speed=1.00x
  const fpsMatch = line.match(/fps=\s*([\d.]+)/);
  const timeMatch = line.match(/time=\s*([\d:.]+)/);
  const bitrateMatch = line.match(/bitrate=\s*([^\s]+)/);
  const speedMatch = line.match(/speed=\s*([^\s]+)/);

  if (fpsMatch || timeMatch || bitrateMatch || speedMatch) {
    slot.stats = {
      fps: fpsMatch ? fpsMatch[1] : slot.stats.fps,
      time: timeMatch ? timeMatch[1] : slot.stats.time,
      bitrate: bitrateMatch ? bitrateMatch[1] : slot.stats.bitrate,
      speed: speedMatch ? speedMatch[1] : slot.stats.speed,
    };
    return true;
  }
  return false;
}

const QUALITY_PROFILES = {
  '480p_1200k': { bitrate: '1200k', numericK: 1200, height: 480, label: '480p Low-Net (1200k CBR)' },
  '720p_2200k': { bitrate: '2200k', numericK: 2200, height: 720, label: '720p Smooth (2200k CBR)' },
  '1080p_3500k': { bitrate: '3500k', numericK: 3500, height: 1080, label: '1080p HD (3500k CBR)' },
  '1080p_4500k': { bitrate: '4500k', numericK: 4500, height: 1080, label: '1080p High (4500k CBR)' },
};

function resolveProfile(profileKey, legacyBitrate) {
  if (profileKey && QUALITY_PROFILES[profileKey]) {
    return { key: profileKey, ...QUALITY_PROFILES[profileKey] };
  }
  const mapLegacy = {
    '1500k': '480p_1200k',
    '2500k': '720p_2200k',
    '3500k': '1080p_3500k',
    '4500k': '1080p_4500k',
  };
  const mapped = mapLegacy[legacyBitrate] || '720p_2200k';
  return { key: mapped, ...QUALITY_PROFILES[mapped] };
}

function buildFfmpegArgs(slot, videoPath, forceCopy = false) {
  const args = [];
  if (slot.loop) {
    args.push('-stream_loop', '-1');
  }
  args.push('-readrate', '1.0', '-readrate_initial_burst', '0.5', '-fflags', '+genpts', '-i', videoPath);

  if (!forceCopy && slot.mode === 'reencode') {
    const prof = resolveProfile(slot.profile, slot.bitrate);
    args.push(
      '-vf', `scale=-2:${prof.height},fps=30`,
      '-c:v', 'libx264',
      '-preset', 'superfast',
      '-tune', 'zerolatency',
      '-b:v', prof.bitrate,
      '-minrate', prof.bitrate,
      '-maxrate', prof.bitrate,
      '-bufsize', prof.bitrate,
      '-pix_fmt', 'yuv420p',
      '-g', '60',
      '-keyint_min', '60',
      '-sc_threshold', '0',
      '-c:a', 'aac',
      '-b:a', '128k',
      '-ar', '44100'
    );
  } else {
    args.push('-c:v', 'copy', '-c:a', 'copy');
  }

  const baseRtmp = (slot.rtmpUrl || 'rtmp://a.rtmp.youtube.com/live2').replace(/\/+$/, '');
  args.push('-flvflags', 'no_duration_filesize', '-f', 'flv', `${baseRtmp}/${slot.streamKey}`);
  return args;
}

function getPreparedPath(videoFile, profileKey) {
  const safeBase = path.basename(videoFile, path.extname(videoFile)).replace(/[^a-zA-Z0-9._-]/g, '_');
  const safeProf = (profileKey || '720p_2200k').replace(/[^a-zA-Z0-9_]/g, '');
  return path.join(PREPARED_DIR, `${safeBase}_${safeProf}_cbr.mp4`);
}

function prepareVideoThenStream(slot, sourcePath) {
  const prof = resolveProfile(slot.profile, slot.bitrate);
  const targetPath = getPreparedPath(slot.videoFile, prof.key);

  if (fs.existsSync(targetPath) && fs.statSync(targetPath).size > 0) {
    pushLog(slot, `Using cached CBR loop file (${prof.label}). Starting 0% CPU stream...`);
    launchFfmpegStream(slot, targetPath, true);
    return;
  }

  const tmpPath = `${targetPath}.tmp.mp4`;
  if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);

  slot._manualStop = false;
  slot.lastError = null;
  slot.status = 'preparing';
  slot.startedAt = Date.now();
  slot.stats = {};
  pushLog(slot, `Preparing flat-CBR YouTube loop file (${prof.label})...`);

  const prepArgs = [
    '-y',
    '-i', sourcePath,
    '-vf', `scale=-2:${prof.height},fps=30`,
    '-c:v', 'libx264',
    '-preset', 'fast',
    '-b:v', prof.bitrate,
    '-minrate', prof.bitrate,
    '-maxrate', prof.bitrate,
    '-bufsize', prof.bitrate,
    '-pix_fmt', 'yuv420p',
    '-g', '60',
    '-keyint_min', '60',
    '-sc_threshold', '0',
    '-c:a', 'aac',
    '-b:a', '128k',
    '-ar', '44100',
    '-movflags', '+faststart',
    tmpPath,
  ];

  const proc = spawn('ffmpeg', prepArgs, { windowsHide: true });
  slot._proc = proc;
  slot.pid = proc.pid;

  let stderrBuffer = '';
  proc.stderr.on('data', (chunk) => {
    stderrBuffer += chunk.toString();
    const parts = stderrBuffer.split(/[\r\n]+/);
    stderrBuffer = parts.pop() || '';
    for (const line of parts) {
      if (!line.trim()) continue;
      if (!parseFfmpegProgress(slot, line)) {
        pushLog(slot, line);
      }
    }
  });

  proc.on('close', (code) => {
    slot._proc = null;
    slot.pid = null;
    if (slot._manualStop) {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      slot.status = 'stopped';
      slot.startedAt = null;
      pushLog(slot, 'Preparation cancelled by user.');
      return;
    }
    if (code !== 0 || !fs.existsSync(tmpPath)) {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      slot.status = 'error';
      slot.startedAt = null;
      slot.lastError = `Video preparation failed (code ${code})`;
      pushLog(slot, `ERROR: ${slot.lastError}`);
      return;
    }
    fs.renameSync(tmpPath, targetPath);
    pushLog(slot, 'Video prepared! Launching seamless 24/7 loop stream...');
    launchFfmpegStream(slot, targetPath, true);
  });
}

function startFfmpegProcess(slot) {
  if (slot._reconnectTimer) {
    clearTimeout(slot._reconnectTimer);
    slot._reconnectTimer = null;
  }

  const videoPath = resolveVideoPath(slot.videoFile);
  if (!videoPath || !fs.existsSync(videoPath)) {
    slot.status = 'error';
    slot.lastError = `Video file not found: ${slot.videoFile}`;
    pushLog(slot, `ERROR: ${slot.lastError}`);
    return;
  }

  if (slot.mode === 'prepared') {
    prepareVideoThenStream(slot, videoPath);
    return;
  }

  launchFfmpegStream(slot, videoPath, false);
}

function launchFfmpegStream(slot, videoPath, forceCopy) {
  slot._manualStop = false;
  slot.lastError = null;
  slot.status = 'running';
  slot.startedAt = Date.now();
  slot.stats = {};

  const args = buildFfmpegArgs(slot, videoPath, forceCopy);
  const modeLabel = forceCopy ? 'Prepared 0% CPU Copy' : (slot.mode === 'reencode' ? 'Live Re-encode' : 'Direct Copy');
  pushLog(slot, `Starting FFmpeg (${modeLabel}) -> ${slot.rtmpUrl}`);

  const proc = spawn('ffmpeg', args, { windowsHide: true });
  slot._proc = proc;
  slot.pid = proc.pid;

  let stderrBuffer = '';
  proc.stderr.on('data', (chunk) => {
    stderrBuffer += chunk.toString();
    const parts = stderrBuffer.split(/[\r\n]+/);
    stderrBuffer = parts.pop() || '';
    for (const line of parts) {
      if (!line.trim()) continue;
      const isProgress = parseFfmpegProgress(slot, line);
      if (!isProgress) {
        pushLog(slot, line);
      }
    }
  });

  proc.on('error', (err) => {
    slot.status = 'error';
    slot.lastError = err.message;
    slot._proc = null;
    slot.pid = null;
    pushLog(slot, `Process error: ${err.message}`);
  });

  proc.on('close', (code) => {
    slot._proc = null;
    slot.pid = null;

    if (slot._manualStop) {
      slot.status = 'stopped';
      slot.startedAt = null;
      pushLog(slot, 'Stream stopped by user.');
      return;
    }

    pushLog(slot, `FFmpeg exited with code ${code}.`);
    if (slot.autoReconnect && slot.loop) {
      slot.status = 'reconnecting';
      slot.lastError = `Exited (code ${code}), reconnecting in 5s...`;
      pushLog(slot, 'Auto-reconnect enabled: restarting in 5 seconds...');
      slot._reconnectTimer = setTimeout(() => {
        if (!slot._manualStop) {
          startFfmpegProcess(slot);
        }
      }, 5000);
    } else {
      slot.status = code === 0 ? 'stopped' : 'error';
      slot.startedAt = null;
      if (code !== 0) {
        slot.lastError = `FFmpeg exited with code ${code}`;
      }
    }
  });
}

function stopFfmpegProcess(slot) {
  slot._manualStop = true;
  if (slot._reconnectTimer) {
    clearTimeout(slot._reconnectTimer);
    slot._reconnectTimer = null;
  }
  if (slot._proc) {
    try {
      slot._proc.stdin.write('q');
    } catch {
      // ignore
    }
    const procRef = slot._proc;
    setTimeout(() => {
      if (procRef && !procRef.killed) {
        try {
          procRef.kill('SIGTERM');
        } catch {
          // ignore
        }
      }
    }, 1500);
  }
  slot.status = 'stopped';
  slot.startedAt = null;
  slot.pid = null;
}

function serializeSlot(slot) {
  return {
    id: slot.id,
    name: slot.name,
    videoFile: slot.videoFile,
    rtmpUrl: slot.rtmpUrl,
    streamKeyMasked: maskKey(slot.streamKey),
    hasStreamKey: Boolean(slot.streamKey),
    mode: slot.mode,
    profile: slot.profile || '720p_2200k',
    bitrate: slot.bitrate,
    loop: slot.loop,
    autoReconnect: slot.autoReconnect,
    status: slot.status,
    startedAt: slot.startedAt,
    pid: slot.pid,
    stats: slot.stats,
    logs: slot.logs,
    lastError: slot.lastError,
  };
}

// Routes
app.get('/api/health', (_req, res) => {
  const probe = spawn('ffmpeg', ['-version'], { windowsHide: true });
  let out = '';
  probe.stdout.on('data', (d) => { out += d.toString(); });
  probe.on('error', () => {
    res.json({ ok: false, ffmpeg: false, message: 'FFmpeg not found in PATH' });
  });
  probe.on('close', (code) => {
    const firstLine = out.split(/\r?\n/)[0] || '';
    res.json({ ok: code === 0, ffmpeg: code === 0, version: firstLine });
  });
});

app.get('/api/videos', (_req, res) => {
  const entries = fs.readdirSync(VIDEOS_DIR, { withFileTypes: true });
  const videos = entries
    .filter((e) => e.isFile() && ALLOWED_VIDEO_EXTS.has(path.extname(e.name).toLowerCase()))
    .map((e) => {
      const stat = fs.statSync(path.join(VIDEOS_DIR, e.name));
      return {
        name: e.name,
        sizeBytes: stat.size,
        modifiedAt: stat.mtimeMs,
      };
    })
    .sort((a, b) => b.modifiedAt - a.modifiedAt);
  res.json({ videos });
});

app.post('/api/videos/upload', upload.single('video'), (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'No video file uploaded' });
  }
  res.json({
    ok: true,
    file: {
      name: req.file.filename,
      sizeBytes: req.file.size,
    },
  });
});

app.delete('/api/videos/:filename', (req, res) => {
  const safeName = path.basename(req.params.filename);
  for (const slot of streams.values()) {
    if (slot.videoFile === safeName && (slot.status === 'running' || slot.status === 'reconnecting')) {
      return res.status(409).json({ error: 'Cannot delete a video that is currently streaming' });
    }
  }
  const target = resolveVideoPath(safeName);
  if (!target || !fs.existsSync(target)) {
    return res.status(404).json({ error: 'Video not found' });
  }
  fs.unlinkSync(target);
  res.json({ ok: true });
});

app.get('/api/streams', (_req, res) => {
  res.json({
    streams: Array.from(streams.values()).map(serializeSlot),
  });
});

app.post('/api/streams/start', (req, res) => {
  const {
    id,
    name,
    videoFile,
    rtmpUrl,
    streamKey,
    mode,
    profile,
    bitrate,
    loop,
    autoReconnect,
  } = req.body || {};

  const existing = id ? streams.get(id) : null;
  const resolvedKey = streamKey || (existing ? existing.streamKey : '');
  if (!videoFile) {
    return res.status(400).json({ error: 'Please select a video file' });
  }
  if (!resolvedKey) {
    return res.status(400).json({ error: 'Please enter your YouTube Stream Key' });
  }

  const slotId = id || `stream_${Date.now()}`;
  if (existing && (existing.status === 'running' || existing.status === 'reconnecting' || existing.status === 'preparing')) {
    stopFfmpegProcess(existing);
  }

  const slot = existing || {
    id: slotId,
    logs: [],
    stats: {},
    _proc: null,
    _manualStop: false,
    _reconnectTimer: null,
  };

  slot.name = (name || 'YouTube 24/7 Stream').trim();
  slot.videoFile = path.basename(videoFile);
  slot.rtmpUrl = (rtmpUrl || 'rtmp://a.rtmp.youtube.com/live2').trim();
  slot.streamKey = resolvedKey.trim();
  const prof = resolveProfile(profile, bitrate);
  slot.mode = ['prepared', 'reencode', 'copy'].includes(mode) ? mode : 'prepared';
  slot.profile = prof.key;
  slot.bitrate = prof.bitrate;
  slot.loop = loop !== false;
  slot.autoReconnect = autoReconnect !== false;

  streams.set(slotId, slot);
  saveSlots();
  startFfmpegProcess(slot);

  res.json({ ok: true, stream: serializeSlot(slot) });
});

app.post('/api/streams/:id/stop', (req, res) => {
  const slot = streams.get(req.params.id);
  if (!slot) {
    return res.status(404).json({ error: 'Stream slot not found' });
  }
  stopFfmpegProcess(slot);
  res.json({ ok: true, stream: serializeSlot(slot) });
});

app.delete('/api/streams/:id', (req, res) => {
  const slot = streams.get(req.params.id);
  if (!slot) {
    return res.status(404).json({ error: 'Stream slot not found' });
  }
  stopFfmpegProcess(slot);
  streams.delete(req.params.id);
  saveSlots();
  res.json({ ok: true });
});

app.use((err, _req, res, _next) => {
  res.status(400).json({ error: err.message || 'Request failed' });
});

loadSavedSlots();

const server = app.listen(PORT, () => {
  console.log(`PulseStream running at http://localhost:${PORT}`);
});

function shutdown() {
  for (const slot of streams.values()) {
    stopFfmpegProcess(slot);
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
