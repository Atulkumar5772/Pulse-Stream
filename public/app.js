const el = (id) => document.getElementById(id);
let cachedVideos = [];
let cachedStreams = [];
let uploadInFlight = false;
const openLogsSet = new Set();

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function showToast(msg) {
  const t = el('toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => t.classList.add('hidden'), 3200);
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let val = bytes / 1024;
  let i = 0;
  while (val >= 1024 && i < units.length - 1) {
    val /= 1024;
    i++;
  }
  return `${val.toFixed(1)} ${units[i]}`;
}

function formatUptime(startedAt) {
  if (!startedAt) return '-';
  const secs = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = secs % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function switchView(viewName) {
  document.querySelectorAll('.view').forEach((v) => v.classList.remove('active'));
  document.querySelectorAll('.nav-item, .mnav-btn').forEach((n) => {
    n.classList.toggle('active', n.dataset.view === viewName);
  });
  el(`view-${viewName}`).classList.add('active');
  const labels = { dashboard: 'Overview', streams: 'Streams', library: 'Media Library' };
  el('crumb-current').textContent = labels[viewName] || 'Overview';
}

document.querySelectorAll('.nav-item, .mnav-btn').forEach((btn) => {
  btn.onclick = () => switchView(btn.dataset.view);
});
document.querySelectorAll('[data-goto]').forEach((btn) => {
  btn.onclick = () => switchView(btn.dataset.goto);
});
el('brand-home').onclick = () => switchView('dashboard');
el('crumb-home-btn').onclick = () => switchView('dashboard');

el('dash-new-stream-btn').onclick = () => {
  switchView('streams');
  openStreamEditor();
};
el('dash-upload-btn').onclick = () => switchView('library');
el('library-goto-stream-btn').onclick = () => {
  switchView('streams');
  openStreamEditor();
};

el('step-1').onclick = () => switchView('library');
el('step-2').onclick = () => {
  switchView('streams');
  openStreamEditor();
};
el('step-3').onclick = () => switchView('streams');

function updateWorkflowProgress() {
  const hasVideo = cachedVideos.length > 0;
  const hasSlot = cachedStreams.length > 0;
  const isLive = cachedStreams.some((s) => s.status === 'running' || s.status === 'preparing');

  const states = [
    { id: 'step-1', statusId: 'wf-status-1', done: hasVideo, doneText: `${cachedVideos.length} video ✓`, pendingText: 'Pending' },
    { id: 'step-2', statusId: 'wf-status-2', done: hasSlot, doneText: `${cachedStreams.length} ready ✓`, pendingText: 'Pending' },
    { id: 'step-3', statusId: 'wf-status-3', done: isLive, doneText: 'LIVE ●', pendingText: 'Pending' },
  ];

  let doneCount = 0;
  let foundCurrent = false;
  for (const st of states) {
    const card = el(st.id);
    const label = el(st.statusId);
    card.classList.remove('done', 'current');
    if (st.done) {
      doneCount++;
      card.classList.add('done');
      label.textContent = st.doneText;
    } else if (!foundCurrent) {
      foundCurrent = true;
      card.classList.add('current');
      label.textContent = 'Next →';
    } else {
      label.textContent = st.pendingText;
    }
  }

  const pct = Math.round((doneCount / 3) * 100);
  el('workflow-bar-fill').style.width = `${pct}%`;
  el('workflow-pct-badge').textContent = `${doneCount} / 3 Done`;

  // Show helpful next-step banner in Media Library when videos exist but no stream is set up yet
  el('library-next-banner').classList.toggle('hidden', !(hasVideo && !hasSlot));
}

function openStreamEditor(slot) {
  el('stream-editor-card').classList.remove('hidden');
  if (!slot) {
    el('editor-title').textContent = 'Set up a new stream';
    el('slot-id').value = '';
    el('slot-name').value = 'YouTube 24/7 Stream';
    el('slot-key').value = '';
    el('key-hint').classList.add('hidden');
  } else {
    el('editor-title').textContent = `Edit: ${slot.name}`;
    el('slot-id').value = slot.id;
    el('slot-name').value = slot.name;
    el('slot-video').value = slot.videoFile;
    el('slot-rtmp').value = slot.rtmpUrl;
    el('slot-key').value = '';
    el('key-hint').classList.remove('hidden');
    el('slot-mode').value = slot.mode;
    el('profile-field').style.display = slot.mode === 'copy' ? 'none' : 'flex';
    el('slot-profile').value = slot.profile || '720p_2200k';
    el('slot-loop').checked = slot.loop;
    el('slot-reconnect').checked = slot.autoReconnect;
  }
  syncPlatformTabs(el('slot-rtmp').value.trim());
  el('stream-editor-card').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

el('open-stream-modal-btn').onclick = () => openStreamEditor();
el('close-editor-btn').onclick = () => el('stream-editor-card').classList.add('hidden');

async function checkHealth() {
  const badge = el('ffmpeg-badge');
  try {
    const res = await fetch('/api/health');
    const data = await res.json();
    if (data.ffmpeg) {
      badge.textContent = 'FFmpeg Ready';
      badge.className = 'status-pill status-ok';
    } else {
      badge.textContent = 'FFmpeg Missing';
      badge.className = 'status-pill status-err';
    }
  } catch {
    badge.textContent = 'Server Offline';
    badge.className = 'status-pill status-err';
  }
}

function renderVideos() {
  const q = (el('video-search').value || '').toLowerCase();
  const sort = el('video-sort').value;
  const items = cachedVideos.filter((v) => v.name.toLowerCase().includes(q));

  if (sort === 'largest') items.sort((a, b) => b.sizeBytes - a.sizeBytes);
  else if (sort === 'name') items.sort((a, b) => a.name.localeCompare(b.name));
  else items.sort((a, b) => b.modifiedAt - a.modifiedAt);

  const list = el('video-list');
  if (!items.length) {
    list.innerHTML = '<div class="empty-state"><div class="empty-icon">🎥</div><h3>No videos found</h3><p class="muted-text">Upload an MP4/MKV video above to get started.</p></div>';
    return;
  }

  list.innerHTML = '';
  for (const v of items) {
    const card = document.createElement('div');
    card.className = 'video-card';
    card.innerHTML = `
      <div>
        <div class="video-name">${escapeHtml(v.name)}</div>
        <div class="video-size">${formatBytes(v.sizeBytes)}</div>
      </div>
      <div class="video-actions">
        <button class="btn btn-pink btn-sm use-btn">Stream This</button>
        <button class="btn btn-danger btn-sm del-btn">Delete</button>
      </div>
    `;
    card.querySelector('.use-btn').onclick = () => {
      switchView('streams');
      openStreamEditor();
      el('slot-video').value = v.name;
    };
    card.querySelector('.del-btn').onclick = async () => {
      if (!confirm(`Delete "${v.name}"?`)) return;
      const r = await fetch(`/api/videos/${encodeURIComponent(v.name)}`, { method: 'DELETE' });
      const d = await r.json();
      if (!r.ok) return showToast(d.error || 'Delete failed');
      showToast('Video deleted');
      loadVideos();
    };
    list.appendChild(card);
  }
}

async function loadVideos() {
  const res = await fetch('/api/videos');
  const { videos } = await res.json();
  cachedVideos = videos;

  const totalBytes = videos.reduce((acc, v) => acc + v.sizeBytes, 0);
  const storageStr = videos.length ? `${formatBytes(totalBytes)} used` : '0 MB used';
  el('top-storage-pill').textContent = storageStr;
  el('library-storage-text').textContent = `${storageStr} (${videos.length} video${videos.length === 1 ? '' : 's'})`;
  el('glance-videos').textContent = String(videos.length);
  updateWorkflowProgress();

  const select = el('slot-video');
  const prev = select.value;
  select.innerHTML = videos.length
    ? '<option value="">-- Select a video --</option>'
    : '<option value="">-- No videos yet (click + Upload video) --</option>';
  for (const v of videos) {
    const opt = document.createElement('option');
    opt.value = v.name;
    opt.textContent = `${v.name} (${formatBytes(v.sizeBytes)})`;
    select.appendChild(opt);
  }
  if (prev && videos.some((v) => v.name === prev)) select.value = prev;
  else if (videos.length >= 1) select.value = videos[0].name;

  // Dashboard recent videos (clickable -> opens Stream Setup with video selected)
  const dashVids = el('dash-recent-videos');
  if (!videos.length) {
    dashVids.innerHTML = '<p class="muted-text">No videos uploaded yet.</p>';
  } else {
    dashVids.innerHTML = '';
    for (const v of videos.slice(0, 3)) {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'mini-item mini-item-btn';
      row.innerHTML = `<span><strong>${escapeHtml(v.name)}</strong></span><span class="muted-text">${formatBytes(v.sizeBytes)}</span>`;
      row.onclick = () => {
        switchView('streams');
        openStreamEditor();
        el('slot-video').value = v.name;
      };
      dashVids.appendChild(row);
    }
  }

  renderVideos();
}

function uploadVideoFile(file, isInline = false) {
  if (!file) return;
  if (uploadInFlight) {
    showToast('Another upload is already in progress');
    return;
  }
  uploadInFlight = true;

  const wrap = el(isInline ? 'inline-upload-wrap' : 'upload-progress-wrap');
  const fill = el(isInline ? 'inline-upload-fill' : 'upload-progress-fill');
  const text = el(isInline ? 'inline-upload-text' : 'upload-progress-text');
  wrap.classList.remove('hidden');
  fill.style.width = '0%';
  text.textContent = '0%';

  const xhr = new XMLHttpRequest();
  xhr.open('POST', '/api/videos/upload');
  xhr.upload.onprogress = (e) => {
    if (e.lengthComputable) {
      const pct = Math.round((e.loaded / e.total) * 100);
      fill.style.width = `${pct}%`;
      text.textContent = `${pct}%`;
    }
  };
  xhr.onload = () => {
    uploadInFlight = false;
    wrap.classList.add('hidden');
    el('video-file-input').value = '';
    el('inline-video-upload').value = '';
    if (xhr.status >= 200 && xhr.status < 300) {
      const data = JSON.parse(xhr.responseText);
      showToast(`Uploaded: ${data.file.name}`);
      loadVideos().then(() => {
        el('slot-video').value = data.file.name;
      });
    } else {
      try {
        showToast(JSON.parse(xhr.responseText).error || 'Upload failed');
      } catch {
        showToast('Upload failed');
      }
    }
  };
  xhr.onerror = () => {
    uploadInFlight = false;
    wrap.classList.add('hidden');
    el('video-file-input').value = '';
    el('inline-video-upload').value = '';
    showToast('Upload network error');
  };
  const fd = new FormData();
  fd.append('video', file);
  xhr.send(fd);
}

function statusBadge(status) {
  if (status === 'running') return '<span class="badge badge-live"><span class="pulse-dot"></span>LIVE</span>';
  if (status === 'preparing') return '<span class="badge badge-warn">PREPARING</span>';
  if (status === 'reconnecting') return '<span class="badge badge-warn">RECONNECTING</span>';
  if (status === 'error') return '<span class="badge badge-warn">ERROR</span>';
  return '<span class="badge badge-muted">STOPPED</span>';
}

async function loadStreams() {
  try {
    const res = await fetch('/api/streams');
    const { streams } = await res.json();
    cachedStreams = streams;

    const liveCount = streams.filter((s) => s.status === 'running' || s.status === 'preparing').length;
    el('glance-live').textContent = String(liveCount);
    el('glance-slots').textContent = String(streams.length);
    el('streams-count-label').textContent = `${streams.length} stream${streams.length === 1 ? '' : 's'}`;
    el('top-streams-pill').textContent = liveCount ? `${liveCount} active stream${liveCount > 1 ? 's' : ''}` : 'No active streams';

    updateWorkflowProgress();

    // Dashboard recent streams (clickable -> jumps to Streams)
    const dashStreams = el('dash-recent-streams');
    if (!streams.length) {
      dashStreams.innerHTML = '<p class="muted-text">Your streams will appear here once created.</p>';
    } else {
      dashStreams.innerHTML = '';
      for (const s of streams.slice(0, 3)) {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'mini-item mini-item-btn';
        row.innerHTML = `<span><strong>${escapeHtml(s.name)}</strong></span>${statusBadge(s.status)}`;
        row.onclick = () => switchView('streams');
        dashStreams.appendChild(row);
      }
    }

    const container = el('streams-list');
    if (!streams.length) {
      container.innerHTML = '<div class="empty-state"><div class="empty-icon">((●))</div><h3>Your streams will live here</h3><p class="muted-text">Click "+ New stream" above to launch your first 24/7 channel.</p></div>';
      return;
    }

    container.innerHTML = '';
    for (const s of streams) {
      const card = document.createElement('div');
      card.className = 'stream-card';
      const isActive = s.status === 'running' || s.status === 'reconnecting' || s.status === 'preparing';
      const logsOpen = openLogsSet.has(s.id);
      const logsText = (s.logs && s.logs.length) ? s.logs.slice(-25).join('\n') : 'Waiting for logs...';
      const speedVal = parseFloat((s.stats?.speed || '').replace('x', ''));
      const speedColor = !Number.isNaN(speedVal) ? (speedVal >= 0.98 ? '#16a34a' : '#d97706') : 'inherit';

      card.innerHTML = `
        <div class="stream-top">
          <div>
            <div class="stream-title">
              <h3>${escapeHtml(s.name)}</h3>
              ${statusBadge(s.status)}
            </div>
            <div class="stream-sub">
              Video: <strong>${escapeHtml(s.videoFile)}</strong> · Profile: ${escapeHtml(s.profile || '720p_2200k')} · Loop: ${s.loop ? '24/7' : 'Once'} · Key: ${escapeHtml(s.streamKeyMasked)}
            </div>
          </div>
          <div class="stream-controls">
            ${isActive
              ? '<button class="btn btn-danger btn-sm stop-btn">Stop</button>'
              : '<button class="btn btn-success btn-sm start-btn">Start</button>'}
            <button class="btn btn-outline btn-sm logs-btn">${logsOpen ? 'Hide Logs' : 'Show Logs'}</button>
            <button class="btn btn-outline btn-sm edit-btn">Edit</button>
            <button class="btn btn-outline btn-sm del-btn">Remove</button>
          </div>
        </div>
        <div class="stats-row">
          <span>Uptime: <strong>${isActive ? formatUptime(s.startedAt) : '-'}</strong></span>
          <span>FPS: <strong>${escapeHtml(s.stats?.fps || '-')}</strong></span>
          <span>Bitrate: <strong>${escapeHtml(s.stats?.bitrate || '-')}</strong></span>
          <span>Speed: <strong style="color:${speedColor}">${escapeHtml(s.stats?.speed || '-')}</strong></span>
          <span>Stream Time: <strong>${escapeHtml(s.stats?.time || '-')}</strong></span>
        </div>
        ${s.status === 'preparing' ? '<div class="stream-sub" style="color:#d97706;margin-top:8px;">Preparing flat-CBR cache (happens once per video/quality, then streams at 0% CPU)...</div>' : ''}
        ${s.lastError ? `<div class="stream-sub" style="color:#d97706;margin-top:8px;">${escapeHtml(s.lastError)}</div>` : ''}
        ${logsOpen ? `<div class="logs-box">${escapeHtml(logsText)}</div>` : ''}
      `;

      const logsBox = card.querySelector('.logs-box');
      if (logsBox) logsBox.scrollTop = logsBox.scrollHeight;

      card.querySelector('.logs-btn').onclick = () => {
        if (openLogsSet.has(s.id)) openLogsSet.delete(s.id);
        else openLogsSet.add(s.id);
        loadStreams();
      };

      const stopBtn = card.querySelector('.stop-btn');
      if (stopBtn) {
        stopBtn.onclick = async () => {
          await fetch(`/api/streams/${s.id}/stop`, { method: 'POST' });
          showToast('Stream stopped');
          loadStreams();
        };
      }

      const startBtn = card.querySelector('.start-btn');
      if (startBtn) {
        startBtn.onclick = async () => {
          const r = await fetch('/api/streams/start', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              id: s.id, name: s.name, videoFile: s.videoFile,
              rtmpUrl: s.rtmpUrl, mode: s.mode, profile: s.profile,
              loop: s.loop, autoReconnect: s.autoReconnect,
            }),
          });
          const d = await r.json();
          if (!r.ok) return showToast(d.error || 'Failed to start');
          showToast('Stream started!');
          loadStreams();
        };
      }

      card.querySelector('.edit-btn').onclick = () => openStreamEditor(s);
      card.querySelector('.del-btn').onclick = async () => {
        if (!confirm(`Remove stream "${s.name}"?`)) return;
        await fetch(`/api/streams/${s.id}`, { method: 'DELETE' });
        openLogsSet.delete(s.id);
        showToast('Stream removed');
        loadStreams();
      };

      container.appendChild(card);
    }
  } catch {
    // ignore transient poll error
  }
}

el('video-search').oninput = renderVideos;
el('video-sort').onchange = renderVideos;

const dropZone = el('drop-zone');
const fileInput = el('video-file-input');
fileInput.onchange = (e) => uploadVideoFile(e.target.files[0], false);
el('inline-video-upload').onchange = (e) => uploadVideoFile(e.target.files[0], true);
dropZone.ondragover = (e) => { e.preventDefault(); dropZone.classList.add('dragover'); };
dropZone.ondragleave = () => dropZone.classList.remove('dragover');
dropZone.ondrop = (e) => {
  e.preventDefault();
  dropZone.classList.remove('dragover');
  if (e.dataTransfer.files[0]) uploadVideoFile(e.dataTransfer.files[0], false);
};

function syncPlatformTabs(url) {
  let matched = false;
  document.querySelectorAll('.platform-tab').forEach((tab) => {
    const isMatch = tab.dataset.url === url;
    tab.classList.toggle('active', isMatch);
    if (isMatch) matched = true;
  });
  if (!matched) {
    const customTab = document.querySelector('.platform-tab[data-url="custom"]');
    if (customTab) customTab.classList.add('active');
  }
}

document.querySelectorAll('.platform-tab').forEach((tab) => {
  tab.onclick = () => {
    document.querySelectorAll('.platform-tab').forEach((t) => t.classList.remove('active'));
    tab.classList.add('active');
    if (tab.dataset.url !== 'custom') {
      el('slot-rtmp').value = tab.dataset.url;
    } else {
      el('slot-rtmp').focus();
    }
  };
});

el('slot-rtmp').oninput = (e) => syncPlatformTabs(e.target.value.trim());

el('toggle-key-btn').onclick = () => {
  const input = el('slot-key');
  const isPwd = input.type === 'password';
  input.type = isPwd ? 'text' : 'password';
  el('toggle-key-btn').textContent = isPwd ? 'Hide' : 'Show';
};

el('slot-mode').onchange = (e) => {
  el('profile-field').style.display = e.target.value === 'copy' ? 'none' : 'flex';
};

el('stream-form').onsubmit = async (e) => {
  e.preventDefault();
  const payload = {
    id: el('slot-id').value || undefined,
    name: el('slot-name').value,
    videoFile: el('slot-video').value,
    rtmpUrl: el('slot-rtmp').value,
    streamKey: el('slot-key').value || undefined,
    mode: el('slot-mode').value,
    profile: el('slot-profile').value,
    loop: el('slot-loop').checked,
    autoReconnect: el('slot-reconnect').checked,
  };

  const res = await fetch('/api/streams/start', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json();
  if (!res.ok) return showToast(data.error || 'Failed to start stream');
  showToast('Stream started!');
  el('stream-editor-card').classList.add('hidden');
  loadStreams();
};

checkHealth();
loadVideos();
loadStreams();
setInterval(loadStreams, 2000);
