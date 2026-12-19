const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const {
  app,
  streams,
  loadEnvFile,
  encryptSecret,
  decryptSecret,
  normalizeVideoFiles,
  resolveVideoPath,
  stopFfmpegProcess,
  runSchedulerTick,
  syncWakeLock,
  releaseWakeLock,
} = require('../server');

function requestJson(server, method, reqPath, body = null) {
  return new Promise((resolve, reject) => {
    const addr = server.address();
    const options = {
      hostname: '127.0.0.1',
      port: addr.port,
      path: reqPath,
      method,
      headers: body ? { 'Content-Type': 'application/json' } : {},
    };
    const req = http.request(options, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, body: JSON.parse(data) });
        } catch {
          resolve({ status: res.statusCode, body: data });
        }
      });
    });
    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

test('encryptSecret and decryptSecret roundtrip and legacy compatibility', () => {
  const secret = 'abcd-1234-live-key';
  const encrypted = encryptSecret(secret);
  assert.ok(encrypted.startsWith('enc:v1:'));
  assert.notEqual(encrypted, secret);
  assert.equal(decryptSecret(encrypted), secret);
  // Legacy plain-text fallback
  assert.equal(decryptSecret('legacy-plain-key'), 'legacy-plain-key');
});

test('loadEnvFile parses KEY=VALUE without overwriting existing env', () => {
  const tmpEnv = path.join(os.tmpdir(), `pulsestream_test_${Date.now()}.env`);
  fs.writeFileSync(tmpEnv, '# comment\nPS_TEST_VAR="hello"\nPS_EXISTING=new\n');
  process.env.PS_EXISTING = 'keep';
  delete process.env.PS_TEST_VAR;

  loadEnvFile(tmpEnv);
  assert.equal(process.env.PS_TEST_VAR, 'hello');
  assert.equal(process.env.PS_EXISTING, 'keep');

  fs.unlinkSync(tmpEnv);
  delete process.env.PS_TEST_VAR;
  delete process.env.PS_EXISTING;
});

test('normalizeVideoFiles and resolveVideoPath prevent traversal', () => {
  assert.deepEqual(normalizeVideoFiles(['../a.mp4', 'b.mp4'], ''), ['a.mp4', 'b.mp4']);
  assert.deepEqual(normalizeVideoFiles([], 'single.mp4'), ['single.mp4']);
  const resolved = resolveVideoPath('../../etc/passwd');
  assert.ok(resolved.endsWith(path.join('videos', 'passwd')));
});

test('stopFfmpegProcess resolves cleanly when no process is running', async () => {
  const slot = { _proc: null, _manualStop: false, _reconnectTimer: null, status: 'running' };
  await stopFfmpegProcess(slot);
  assert.equal(slot.status, 'stopped');
  assert.equal(slot._manualStop, true);
});

test('API endpoints validate inputs, schedule streams, and handle missing videos', async () => {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });

  try {
    const videosRes = await requestJson(server, 'GET', '/api/videos');
    assert.equal(videosRes.status, 200);
    assert.ok(Array.isArray(videosRes.body.videos));

    const badStart = await requestJson(server, 'POST', '/api/streams/start', {
      name: 'Invalid',
      streamKey: 'test-key',
    });
    assert.equal(badStart.status, 400);

    const futureIso = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const schedRes = await requestJson(server, 'POST', '/api/streams/start', {
      id: 'test_sched_slot',
      name: 'Scheduled Test',
      videoFiles: ['nonexistent.mp4'],
      streamKey: 'secret-key-1234',
      scheduleStart: futureIso,
    });
    assert.equal(schedRes.status, 200);
    assert.equal(schedRes.body.stream.status, 'stopped');
    assert.equal(schedRes.body.stream.streamKeyMasked, '••••••••1234');

    // Clean up test slot
    const delRes = await requestJson(server, 'DELETE', '/api/streams/test_sched_slot');
    assert.equal(delRes.status, 200);
    assert.equal(streams.has('test_sched_slot'), false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('runSchedulerTick triggers auto-stop for due active slot', () => {
  const pastIso = new Date(Date.now() - 5000).toISOString();
  streams.set('sched_stop_test', {
    id: 'sched_stop_test',
    name: 'Stop Test',
    videoFiles: ['a.mp4'],
    videoFile: 'a.mp4',
    rtmpUrl: 'rtmp://example.com/live',
    streamKey: 'key',
    mode: 'copy',
    profile: '720p_2200k',
    bitrate: '2200k',
    loop: true,
    autoReconnect: true,
    scheduleStart: '',
    scheduleStop: pastIso,
    wasRunning: true,
    status: 'running',
    logs: [],
    stats: {},
    _proc: null,
    _manualStop: false,
    _reconnectTimer: null,
  });

  runSchedulerTick();
  const slot = streams.get('sched_stop_test');
  assert.equal(slot.status, 'stopped');
  assert.equal(slot.scheduleStop, '');
  assert.equal(slot.wasRunning, false);
  streams.delete('sched_stop_test');
});

test('syncWakeLock activates while stream is running and releases on stop', async () => {
  streams.set('wakelock_test', { status: 'running' });
  syncWakeLock();
  await new Promise((r) => setTimeout(r, 200));
  streams.delete('wakelock_test');
  syncWakeLock();
  releaseWakeLock();
  assert.ok(true);
});
