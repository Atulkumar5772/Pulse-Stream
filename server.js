const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { spawn } = require('child_process');

const ROOT_DIR = __dirname;
const LOCAL_BIN_DIR = path.join(ROOT_DIR, 'bin');
if (fs.existsSync(LOCAL_BIN_DIR)) {
  process.env.PATH = `${LOCAL_BIN_DIR}${path.delimiter}${process.env.PATH || ''}`;
}

// Load .env file if present (zero-dependency)
function loadEnvFile(envPath = path.join(ROOT_DIR, '.env')) {
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) {
      process.env[key] = val;
    }
  }
}

loadEnvFile();

const PORT = process.env.PORT || 3456;
const DASHBOARD_PASSWORD = process.env.DASHBOARD_PASSWORD || '';
const MAX_UPLOAD_MB = Math.max(1, Number(process.env.MAX_UPLOAD_MB) || 4096);
const PREVENT_SLEEP = process.env.PREVENT_SLEEP !== 'false';
const VIDEOS_DIR = path.join(ROOT_DIR, 'videos');
const DATA_DIR = path.join(ROOT_DIR, 'data');
const PREPARED_DIR = path.join(DATA_DIR, 'prepared');
const STREAMS_FILE = path.join(DATA_DIR, 'streams.json');
const KEY_FILE = path.join(DATA_DIR, '.key');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');

fs.mkdirSync(VIDEOS_DIR, { recursive: true });
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(PREPARED_DIR, { recursive: true });

// Encryption helper for stream keys at rest
function getEncryptionKey() {
  if (process.env.ENCRYPTION_SECRET) {
    return crypto.createHash('sha256').update(process.env.ENCRYPTION_SECRET).digest();
  }
  if (fs.existsSync(KEY_FILE)) {
    const hex = fs.readFileSync(KEY_FILE, 'utf8').trim();
    if (/^[0-9a-f]{64}$/i.test(hex)) {
      return Buffer.from(hex, 'hex');
    }
  }
  const key = crypto.randomBytes(32);
  fs.writeFileSync(KEY_FILE, key.toString('hex'), { mode: 0o600 });
  return key;
}

function encryptSecret(plain) {
  if (!plain) return '';
  const key = getEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:v1:${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

function decryptSecret(value) {
  if (!value) return '';
  if (!value.startsWith('enc:v1:')) return value; // Backward compatible with plain text
  try {
    const [, , ivHex, tagHex, dataHex] = value.split(':');
    const key = getEncryptionKey();
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'));
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(dataHex, 'hex')),
      decipher.final(),
    ]);
    return decrypted.toString('utf8');
  } catch {
    return '';
  }
}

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
  limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (!ALLOWED_VIDEO_EXTS.has(ext)) {
      return cb(new Error(`Unsupported file type: ${ext}`));
    }
    cb(null, true);
  },
});

// Runtime state for active/saved stream slots & video metadata cache
const streams = new Map();
const videoMetaCache = new Map();
let wakeLockProc = null;

function hasActiveStream() {
  for (const s of streams.values()) {
    if (['running', 'preparing', 'reconnecting'].includes(s.status)) {
      return true;
    }
  }
  return false;
}

function releaseWakeLock() {
  if (!wakeLockProc) return;
  const proc = wakeLockProc;
  wakeLockProc = null;
  try {
    if (proc.stdin) proc.stdin.end();
  } catch {
    // ignore
  }
  setTimeout(() => {
    try {
      if (!proc.killed) proc.kill();
    } catch {
      // ignore
    }
  }, 500).unref();
}

function syncWakeLock() {
  if (!PREVENT_SLEEP || !hasActiveStream()) {
    releaseWakeLock();
    return;
  }
  if (wakeLockProc) return;

  if (process.platform === 'win32') {
    const psScript = [
      'Add-Type -Name SleepUtil -Namespace Win32 -MemberDefinition \'[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint esFlags);\'',
      '$null = [Win32.SleepUtil]::SetThreadExecutionState([uint32]2147483649)',
      'while ($null -ne [Console]::In.ReadLine()) {}',
      '$null = [Win32.SleepUtil]::SetThreadExecutionState([uint32]2147483648)',
    ].join('; ');
    const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
    const proc = spawn('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-WindowStyle',
      'Hidden',
      '-EncodedCommand',
      encoded,
    ], { windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] });
    proc.on('error', () => {
      if (wakeLockProc === proc) wakeLockProc = null;
    });
    proc.on('close', () => {
      if (wakeLockProc === proc) wakeLockProc = null;
    });
    wakeLockProc = proc;
  } else if (process.platform === 'darwin') {
    const proc = spawn('caffeinate', ['-i', '-w', String(process.pid)], {
      stdio: 'ignore',
    });
    proc.on('error', () => {
      if (wakeLockProc === proc) wakeLockProc = null;
    });
    proc.on('close', () => {
      if (wakeLockProc === proc) wakeLockProc = null;
    });
    wakeLockProc = proc;
  }
}

function normalizeVideoFiles(videoFiles, videoFile) {
  const list = Array.isArray(videoFiles) && videoFiles.length
    ? videoFiles
    : (videoFile ? [videoFile] : []);
  return list.map((f) => path.basename(String(f))).filter(Boolean);
}

function loadSavedSlots() {
  if (!fs.existsSync(STREAMS_FILE)) return;
  try {
    const raw = JSON.parse(fs.readFileSync(STREAMS_FILE, 'utf8'));
    if (Array.isArray(raw)) {
      for (const item of raw) {
        const videoFiles = normalizeVideoFiles(item.videoFiles, item.videoFile);
        streams.set(item.id, {
          ...item,
          videoFiles,
          videoFile: videoFiles[0] || '',
          streamKey: decryptSecret(item.streamKey),
          scheduleStart: item.scheduleStart || '',
          scheduleStop: item.scheduleStop || '',
          wasRunning: Boolean(item.wasRunning),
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
    videoFile: s.videoFiles[0] || s.videoFile || '',
    videoFiles: s.videoFiles,
    rtmpUrl: s.rtmpUrl,
    streamKey: encryptSecret(s.streamKey),
    mode: s.mode,
    profile: s.profile,
    bitrate: s.bitrate,
    loop: s.loop,
    autoReconnect: s.autoReconnect,
    scheduleStart: s.scheduleStart || '',
    scheduleStop: s.scheduleStop || '',
    wasRunning: Boolean(s.wasRunning),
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

function writeConcatPlaylist(slotId, filePaths) {
  const safeId = String(slotId).replace(/[^a-zA-Z0-9._-]/g, '_');
  const listPath = path.join(PREPARED_DIR, `playlist_${safeId}.txt`);
  const content = filePaths
    .map((fp) => `file '${fp.replace(/'/g, "'\\''")}'`)
    .join('\n');
  fs.writeFileSync(listPath, content, 'utf8');
  return listPath;
}

function buildFfmpegArgs(slot, inputPath, forceCopy = false, isConcat = false) {
  const args = [];
  if (slot.loop) {
    args.push('-stream_loop', '-1');
  }
  if (isConcat) {
    args.push('-f', 'concat', '-safe', '0');
  }
  args.push('-readrate', '1.0', '-readrate_initial_burst', '0.5', '-fflags', '+genpts', '-i', inputPath);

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

function prepareSingleFile(slot, videoFile, sourcePath, prof) {
  return new Promise((resolve, reject) => {
    const targetPath = getPreparedPath(videoFile, prof.key);
    if (fs.existsSync(targetPath) && fs.statSync(targetPath).size > 0) {
      return resolve(targetPath);
    }

    const tmpPath = `${targetPath}.tmp.mp4`;
    if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);

    pushLog(slot, `Preparing flat-CBR cache for "${videoFile}" (${prof.label})...`);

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
      if (slot._proc !== proc) return;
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

    proc.on('error', (err) => {
      if (slot._proc === proc) {
        slot._proc = null;
        slot.pid = null;
      }
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      reject(new Error(`FFmpeg launch failed: ${err.message}`));
    });

    proc.on('close', (code) => {
      if (slot._proc === proc) {
        slot._proc = null;
        slot.pid = null;
      }
      if (slot._manualStop || slot._proc !== null) {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
        return reject(new Error('CANCELLED'));
      }
      if (code !== 0 || !fs.existsSync(tmpPath)) {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
        return reject(new Error(`Video preparation failed (code ${code})`));
      }
      fs.renameSync(tmpPath, targetPath);
      resolve(targetPath);
    });
  });
}

async function prepareVideosThenStream(slot, videoPaths) {
  const prof = resolveProfile(slot.profile, slot.bitrate);
  slot._manualStop = false;
  slot.lastError = null;
  slot.status = 'preparing';
  slot.startedAt = Date.now();
  slot.stats = {};
  syncWakeLock();

  try {
    const preparedPaths = [];
    for (let i = 0; i < videoPaths.length; i++) {
      if (slot._manualStop) return;
      const outPath = await prepareSingleFile(slot, slot.videoFiles[i], videoPaths[i], prof);
      preparedPaths.push(outPath);
    }

    if (slot._manualStop) return;

    pushLog(slot, `All ${preparedPaths.length} video(s) ready! Launching 0% CPU loop stream...`);
    if (preparedPaths.length === 1) {
      launchFfmpegStream(slot, preparedPaths[0], true, false);
    } else {
      const playlistPath = writeConcatPlaylist(slot.id, preparedPaths);
      launchFfmpegStream(slot, playlistPath, true, true);
    }
  } catch (err) {
    if (err.message === 'CANCELLED' || slot._manualStop) {
      slot.status = 'stopped';
      slot.startedAt = null;
      pushLog(slot, 'Preparation cancelled by user.');
      return;
    }
    slot.status = 'error';
    slot.startedAt = null;
    slot.lastError = err.message;
    pushLog(slot, `ERROR: ${err.message}`);
    syncWakeLock();
  }
}

function startFfmpegProcess(slot) {
  if (slot._reconnectTimer) {
    clearTimeout(slot._reconnectTimer);
    slot._reconnectTimer = null;
  }

  const files = normalizeVideoFiles(slot.videoFiles, slot.videoFile);
  if (!files.length) {
    slot.status = 'error';
    slot.lastError = 'No video files selected';
    pushLog(slot, `ERROR: ${slot.lastError}`);
    return;
  }

  const videoPaths = [];
  for (const f of files) {
    const vp = resolveVideoPath(f);
    if (!vp || !fs.existsSync(vp)) {
      slot.status = 'error';
      slot.lastError = `Video file not found: ${f}`;
      pushLog(slot, `ERROR: ${slot.lastError}`);
      return;
    }
    videoPaths.push(vp);
  }

  if (slot.mode === 'prepared') {
    prepareVideosThenStream(slot, videoPaths);
    return;
  }

  if (videoPaths.length === 1) {
    launchFfmpegStream(slot, videoPaths[0], false, false);
  } else {
    const playlistPath = writeConcatPlaylist(slot.id, videoPaths);
    launchFfmpegStream(slot, playlistPath, false, true);
  }
}

function launchFfmpegStream(slot, inputPath, forceCopy, isConcat = false) {
  slot._manualStop = false;
  slot.lastError = null;
  slot.status = 'running';
  slot.startedAt = Date.now();
  slot.stats = {};
  syncWakeLock();

  const args = buildFfmpegArgs(slot, inputPath, forceCopy, isConcat);
  const modeLabel = forceCopy ? 'Prepared 0% CPU Copy' : (slot.mode === 'reencode' ? 'Live Re-encode' : 'Direct Copy');
  const countLabel = slot.videoFiles.length > 1 ? ` (${slot.videoFiles.length} videos)` : '';
  pushLog(slot, `Starting FFmpeg (${modeLabel}${countLabel}) -> ${slot.rtmpUrl}`);

  const proc = spawn('ffmpeg', args, { windowsHide: true });
  slot._proc = proc;
  slot.pid = proc.pid;

  let stderrBuffer = '';
  proc.stderr.on('data', (chunk) => {
    if (slot._proc !== proc) return;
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

  proc.on('error', (err) => {
    if (slot._proc !== proc) return;
    slot.status = 'error';
    slot.lastError = err.message;
    slot._proc = null;
    slot.pid = null;
    pushLog(slot, `Process error: ${err.message}`);
  });

  proc.on('close', (code) => {
    if (slot._proc !== proc) return; // Ignore stale process close after restart
    slot._proc = null;
    slot.pid = null;

    if (slot._manualStop) {
      slot.status = 'stopped';
      slot.startedAt = null;
      pushLog(slot, 'Stream stopped by user.');
      syncWakeLock();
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
      if (code === 0) {
        slot.wasRunning = false;
        saveSlots();
      } else {
        slot.lastError = `FFmpeg exited with code ${code}`;
      }
      syncWakeLock();
    }
  });
}

function stopFfmpegProcess(slot) {
  slot._manualStop = true;
  if (slot._reconnectTimer) {
    clearTimeout(slot._reconnectTimer);
    slot._reconnectTimer = null;
  }

  const procRef = slot._proc;
  slot._proc = null;
  slot.pid = null;
  slot.status = 'stopped';
  slot.startedAt = null;
  syncWakeLock();

  if (!procRef) {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };

    procRef.once('close', done);
    procRef.once('error', done);

    try {
      procRef.stdin.write('q');
    } catch {
      // ignore
    }

    setTimeout(() => {
      if (!settled) {
        try {
          procRef.kill('SIGKILL');
        } catch {
          // ignore
        }
        done();
      }
    }, 1500).unref();
  });
}

function probeVideoMetadata(filePath, cacheKey) {
  if (videoMetaCache.has(cacheKey)) {
    return Promise.resolve(videoMetaCache.get(cacheKey));
  }
  return new Promise((resolve) => {
    const proc = spawn('ffprobe', [
      '-v', 'quiet',
      '-print_format', 'json',
      '-show_format',
      '-show_streams',
      filePath,
    ], { windowsHide: true });

    let out = '';
    proc.stdout.on('data', (d) => { out += d.toString(); });
    proc.on('error', () => resolve(null));
    proc.on('close', (code) => {
      if (code !== 0 || !out) return resolve(null);
      try {
        const parsed = JSON.parse(out);
        const vStream = (parsed.streams || []).find((s) => s.codec_type === 'video');
        const durationSec = parsed.format && parsed.format.duration ? Math.round(Number(parsed.format.duration)) : null;
        const meta = {
          durationSec: Number.isFinite(durationSec) ? durationSec : null,
          width: vStream ? vStream.width : null,
          height: vStream ? vStream.height : null,
          codec: vStream ? vStream.codec_name : null,
        };
        videoMetaCache.set(cacheKey, meta);
        resolve(meta);
      } catch {
        resolve(null);
      }
    });
  });
}

function cleanupPreparedForVideo(filename) {
  const safeBase = path.basename(filename, path.extname(filename)).replace(/[^a-zA-Z0-9._-]/g, '_');
  if (!safeBase || !fs.existsSync(PREPARED_DIR)) return;
  const prefix = `${safeBase}_`;
  for (const entry of fs.readdirSync(PREPARED_DIR)) {
    if (entry.startsWith(prefix) && (entry.endsWith('_cbr.mp4') || entry.endsWith('.tmp.mp4'))) {
      try {
        fs.unlinkSync(path.join(PREPARED_DIR, entry));
      } catch {
        // ignore
      }
    }
  }
}

function serializeSlot(slot) {
  return {
    id: slot.id,
    name: slot.name,
    videoFile: slot.videoFiles[0] || slot.videoFile || '',
    videoFiles: slot.videoFiles,
    rtmpUrl: slot.rtmpUrl,
    streamKeyMasked: maskKey(slot.streamKey),
    hasStreamKey: Boolean(slot.streamKey),
    mode: slot.mode,
    profile: slot.profile || '720p_2200k',
    bitrate: slot.bitrate,
    loop: slot.loop,
    autoReconnect: slot.autoReconnect,
    scheduleStart: slot.scheduleStart || '',
    scheduleStop: slot.scheduleStop || '',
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
    res.json({ ok: false, ffmpeg: false, wakeLockActive: Boolean(wakeLockProc), message: 'FFmpeg not found in PATH' });
  });
  probe.on('close', (code) => {
    const firstLine = out.split(/\r?\n/)[0] || '';
    res.json({ ok: code === 0, ffmpeg: code === 0, wakeLockActive: Boolean(wakeLockProc), version: firstLine });
  });
});

app.get('/api/videos', async (_req, res) => {
  const entries = fs.readdirSync(VIDEOS_DIR, { withFileTypes: true });
  const rawVideos = entries
    .filter((e) => e.isFile() && ALLOWED_VIDEO_EXTS.has(path.extname(e.name).toLowerCase()))
    .map((e) => {
      const fullPath = path.join(VIDEOS_DIR, e.name);
      const stat = fs.statSync(fullPath);
      return {
        name: e.name,
        sizeBytes: stat.size,
        modifiedAt: stat.mtimeMs,
        fullPath,
      };
    })
    .sort((a, b) => b.modifiedAt - a.modifiedAt);

  const videos = await Promise.all(
    rawVideos.map(async (v) => {
      const cacheKey = `${v.name}:${v.sizeBytes}:${v.modifiedAt}`;
      const meta = await probeVideoMetadata(v.fullPath, cacheKey);
      return {
        name: v.name,
        sizeBytes: v.sizeBytes,
        modifiedAt: v.modifiedAt,
        meta,
      };
    })
  );

  res.json({ videos });
});

app.get('/api/videos/:filename/stream', (req, res) => {
  const target = resolveVideoPath(req.params.filename);
  if (!target || !fs.existsSync(target)) {
    return res.status(404).json({ error: 'Video not found' });
  }
  res.sendFile(target);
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
    const usesVideo = slot.videoFiles.includes(safeName) || slot.videoFile === safeName;
    if (usesVideo && ['running', 'reconnecting', 'preparing'].includes(slot.status)) {
      return res.status(409).json({ error: 'Cannot delete a video that is currently streaming or preparing' });
    }
  }
  const target = resolveVideoPath(safeName);
  if (!target || !fs.existsSync(target)) {
    return res.status(404).json({ error: 'Video not found' });
  }
  fs.unlinkSync(target);
  cleanupPreparedForVideo(safeName);
  res.json({ ok: true });
});

app.get('/api/streams', (_req, res) => {
  res.json({
    streams: Array.from(streams.values()).map(serializeSlot),
  });
});

app.post('/api/streams/start', async (req, res) => {
  const {
    id,
    name,
    videoFile,
    videoFiles,
    rtmpUrl,
    streamKey,
    mode,
    profile,
    bitrate,
    loop,
    autoReconnect,
    scheduleStart,
    scheduleStop,
  } = req.body || {};

  const existing = id ? streams.get(id) : null;
  const resolvedFiles = normalizeVideoFiles(videoFiles, videoFile);
  const resolvedKey = streamKey || (existing ? existing.streamKey : '');
  if (!resolvedFiles.length) {
    return res.status(400).json({ error: 'Please select at least one video file' });
  }
  if (!resolvedKey) {
    return res.status(400).json({ error: 'Please enter your Stream Key' });
  }

  const slotId = id || `stream_${Date.now()}`;
  if (existing && ['running', 'reconnecting', 'preparing'].includes(existing.status)) {
    await stopFfmpegProcess(existing);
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
  slot.videoFiles = resolvedFiles;
  slot.videoFile = resolvedFiles[0];
  slot.rtmpUrl = (rtmpUrl || 'rtmp://a.rtmp.youtube.com/live2').trim();
  slot.streamKey = resolvedKey.trim();
  const prof = resolveProfile(profile, bitrate);
  slot.mode = ['prepared', 'reencode', 'copy'].includes(mode) ? mode : 'prepared';
  slot.profile = prof.key;
  slot.bitrate = prof.bitrate;
  slot.loop = loop !== false;
  slot.autoReconnect = autoReconnect !== false;
  slot.scheduleStart = scheduleStart ? String(scheduleStart) : '';
  slot.scheduleStop = scheduleStop ? String(scheduleStop) : '';

  const startMs = slot.scheduleStart ? Date.parse(slot.scheduleStart) : NaN;
  const isFutureStart = Number.isFinite(startMs) && startMs > Date.now();

  streams.set(slotId, slot);

  if (isFutureStart) {
    slot.wasRunning = false;
    slot.status = 'stopped';
    slot.startedAt = null;
    pushLog(slot, `Scheduled to start at ${new Date(startMs).toLocaleString()}`);
    saveSlots();
  } else {
    slot.wasRunning = true;
    saveSlots();
    startFfmpegProcess(slot);
  }

  res.json({ ok: true, stream: serializeSlot(slot) });
});

app.post('/api/streams/:id/stop', async (req, res) => {
  const slot = streams.get(req.params.id);
  if (!slot) {
    return res.status(404).json({ error: 'Stream slot not found' });
  }
  slot.wasRunning = false;
  saveSlots();
  await stopFfmpegProcess(slot);
  res.json({ ok: true, stream: serializeSlot(slot) });
});

app.delete('/api/streams/:id', async (req, res) => {
  const slot = streams.get(req.params.id);
  if (!slot) {
    return res.status(404).json({ error: 'Stream slot not found' });
  }
  await stopFfmpegProcess(slot);
  streams.delete(req.params.id);
  saveSlots();
  res.json({ ok: true });
});

app.use((err, _req, res, _next) => {
  if (err && err.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({ error: `File too large. Max upload size is ${MAX_UPLOAD_MB} MB.` });
  }
  res.status(400).json({ error: err.message || 'Request failed' });
});

function runSchedulerTick() {
  const now = Date.now();
  let changed = false;

  for (const slot of streams.values()) {
    if (slot.scheduleStart) {
      const startMs = Date.parse(slot.scheduleStart);
      if (Number.isFinite(startMs) && now >= startMs) {
        slot.scheduleStart = '';
        slot.wasRunning = true;
        changed = true;
        if (slot.status === 'stopped') {
          pushLog(slot, 'Schedule triggered: starting stream...');
          startFfmpegProcess(slot);
        }
      }
    }
    if (slot.scheduleStop) {
      const stopMs = Date.parse(slot.scheduleStop);
      if (Number.isFinite(stopMs) && now >= stopMs) {
        slot.scheduleStop = '';
        slot.wasRunning = false;
        changed = true;
        if (['running', 'preparing', 'reconnecting'].includes(slot.status)) {
          pushLog(slot, 'Schedule triggered: stopping stream...');
          stopFfmpegProcess(slot);
        }
      }
    }
  }

  if (changed) {
    saveSlots();
  }
}

function startServer() {
  loadSavedSlots();

  // Auto-resume streams that were running before server reboot
  for (const slot of streams.values()) {
    if (slot.wasRunning) {
      pushLog(slot, 'Auto-resuming stream from previous session...');
      startFfmpegProcess(slot);
    }
  }

  const schedulerTimer = setInterval(runSchedulerTick, 10000);
  schedulerTimer.unref();

  const server = app.listen(PORT, () => {
    console.log(`PulseStream running at http://localhost:${PORT}`);
  });

  async function shutdown() {
    clearInterval(schedulerTimer);
    await Promise.all(Array.from(streams.values()).map((slot) => stopFfmpegProcess(slot)));
    releaseWakeLock();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  }

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  return server;
}

if (require.main === module) {
  startServer();
}

module.exports = {
  app,
  streams,
  loadEnvFile,
  encryptSecret,
  decryptSecret,
  normalizeVideoFiles,
  resolveVideoPath,
  cleanupPreparedForVideo,
  stopFfmpegProcess,
  runSchedulerTick,
  loadSavedSlots,
  saveSlots,
  syncWakeLock,
  releaseWakeLock,
  startServer,
};
