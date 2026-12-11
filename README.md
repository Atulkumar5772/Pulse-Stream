# PulseStream

[![Node.js](https://img.shields.io/badge/Node.js-18%2B%20%7C%2022%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![FFmpeg](https://img.shields.io/badge/FFmpeg-Required-007808?logo=ffmpeg&logoColor=white)](https://ffmpeg.org/)
[![Express](https://img.shields.io/badge/Express-5.x-000000?logo=express&logoColor=white)](https://expressjs.com/)
[![Docker](https://img.shields.io/badge/Docker-Ready-2496ED?logo=docker&logoColor=white)](https://www.docker.com/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

**PulseStream** is a free, self-hosted 24/7 live-streaming studio built with **Node.js**, **Express**, and **FFmpeg**. It lets you broadcast pre-recorded videos continuously (or as single scheduled runs) to **YouTube**, **Twitch**, or any custom **RTMP / RTMPS** server from a clean web dashboard — without recurring SaaS subscriptions.

---

## Table of Contents

- [Overview](#overview)
- [Key Features](#key-features)
- [Architecture & Streaming Pipeline](#architecture--streaming-pipeline)
- [Quality Profiles & Bandwidth Guide](#quality-profiles--bandwidth-guide)
- [Quick Start (Local)](#quick-start-local)
- [Docker Deployment](#docker-deployment)
- [24/7 Cloud VPS Deployment (Ubuntu + PM2)](#247-cloud-vps-deployment-ubuntu--pm2)
- [Environment Variables](#environment-variables)
- [REST API Reference](#rest-api-reference)
- [Project Structure](#project-structure)
- [YouTube Live Notes](#youtube-live-notes)
- [Troubleshooting](#troubleshooting)
- [License](#license)

---

## Overview

Cloud loop-streaming services charge monthly fees to run FFmpeg on remote servers. **PulseStream** gives you the same workflow on your own machine or any low-cost/free Linux VPS:

1. Upload your video once through the Media Library (or directly inside the Stream Setup form).
2. Choose **Auto-Prepare + 0% CPU Loop** to normalize the video once into a flat-CBR, YouTube-compliant MP4.
3. Broadcast 24/7 using `-c copy` with near-zero CPU overhead and automatic reconnect protection.

---

## Key Features

- **Modern Multi-View Web Studio:**
  - **Dashboard:** Live KPI counters, interactive 3-step Quick Start Workflow (`Upload a Video` → `Set Up a Stream` → `Go Live`), and clickable recent items.
  - **Streams:** Multi-slot stream manager, segmented platform selector (`YouTube RTMP`, `YouTube RTMPS`, `Twitch`, `Custom RTMP`), inline video upload, live FPS/Bitrate/Speed metrics, and collapsible FFmpeg logs.
  - **Media Library:** Drag-and-drop upload with real-time progress bar, storage tracker, search, sort (`Newest`, `Largest`, `Name`), and one-click `Stream This`.
- **Three Streaming Modes:**
  - **Auto-Prepare + 0% CPU Loop (Recommended):** Pre-encodes once into a cached flat-CBR MP4 (`30 fps`, `yuv420p`, `2s` keyframes, `aac 44.1 kHz`) in `data/prepared/`, then loops with `-stream_loop -1 -c copy`.
  - **Live Re-encode (Zero-Latency):** Real-time `libx264` (`-preset superfast -tune zerolatency`) with strict CBR bounds.
  - **Direct Copy:** Streams raw compatible MP4/FLV files directly without re-encoding.
- **Auto-Reconnect Watchdog:** Automatically restarts FFmpeg after 5 seconds if an RTMP connection drops unexpectedly.
- **Security & Secret Hygiene:**
  - Masks stream keys in API responses and redacts them from logs.
  - Optional HTTP Basic Auth via `DASHBOARD_PASSWORD` using constant-time comparison (`crypto.timingSafeEqual`).
  - Path-traversal protection on video upload, playback, and deletion.
  - Graceful shutdown (`SIGINT` / `SIGTERM`) that cleanly stops active FFmpeg child processes.

---

## Architecture & Streaming Pipeline

```mermaid
flowchart LR
  UI["Web Studio UI (Dashboard / Streams / Library)"] -->|"REST API"| Server["Node.js + Express Server"]
  Server -->|"Mode: prepared (first run)"| Prep["FFmpeg One-Time Flat-CBR Cache"]
  Prep -->|"data/prepared/*.mp4"| Loop["FFmpeg 0% CPU Loop (-stream_loop -1 -c copy)"]
  Server -->|"Mode: reencode / copy"| Loop
  Loop -->|"RTMP / RTMPS"| Dest["YouTube / Twitch / Custom Ingest"]
```

### Why Auto-Prepare Uses ~0% CPU
Live software encoding (`libx264`) at 1080p can consume high CPU and fall below `1.00x` real-time speed on low-power servers. **Auto-Prepare** performs the encode step **once** before going live and caches the result. Every subsequent loop iteration streams with `-c:v copy -c:a copy`, keeping CPU usage near 0% and locking playback speed at `1.00x`.

---

## Quality Profiles & Bandwidth Guide

| Profile Key | Resolution | Video Bitrate | Audio Bitrate | Keyframe Interval | Approx. Monthly Outbound (24/7) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `480p_1200k` | 480p | 1200 kbps CBR | 128 kbps AAC | 2s (`-g 60`) | ~415 GB / month |
| `720p_2200k` | 720p (Default) | 2200 kbps CBR | 128 kbps AAC | 2s (`-g 60`) | ~730 GB / month |
| `1080p_3500k` | 1080p | 3500 kbps CBR | 128 kbps AAC | 2s (`-g 60`) | ~1.15 TB / month |
| `1080p_4500k` | 1080p High | 4500 kbps CBR | 128 kbps AAC | 2s (`-g 60`) | ~1.45 TB / month |

> **Note:** Make sure your hosting provider's monthly outbound bandwidth allowance covers your chosen bitrate and number of simultaneous streams.

---

## Quick Start (Local)

### Prerequisites
- **Node.js** `18+` (tested on `v24.22.3`)
- **FFmpeg** installed and available in your system `PATH`

Verify both are installed:
```bash
node -v
ffmpeg -version
```

### Installation & Run
```bash
git clone https://github.com/<your-username>/pulsestream.git
cd pulsestream
npm install
npm start
```

Open `http://localhost:3456` in your browser.

---

## Docker Deployment

PulseStream includes a `Dockerfile` (`node:22-alpine` + `ffmpeg`) and `docker-compose.yml` with persistent volumes for `./videos` and `./data`.

```bash
docker compose up -d --build
```

To protect the dashboard with a password in Docker, set `DASHBOARD_PASSWORD` in `docker-compose.yml`:
```yaml
environment:
  - PORT=3456
  - DASHBOARD_PASSWORD=your-strong-password
```

---

## 24/7 Cloud VPS Deployment (Ubuntu + PM2)

To keep streams running 24/7 when your local computer is powered off, deploy PulseStream on an Ubuntu VPS:

```bash
# 1. Install system dependencies
sudo apt update && sudo apt install -y ffmpeg nodejs npm git

# 2. Clone and install
git clone https://github.com/<your-username>/pulsestream.git
cd pulsestream
npm install --omit=dev

# 3. Start with PM2 (set a strong password for public VPS access)
DASHBOARD_PASSWORD="your-strong-password" npx pm2 start server.js --name pulsestream
npx pm2 save
npx pm2 startup
```

### Firewall Configuration
If accessing the dashboard remotely, allow port `3456` (or place it behind Nginx with HTTPS):
```bash
sudo ufw allow 3456/tcp
```

---

## Environment Variables

Copy `.env.example` to `.env` if needed, or pass variables directly when starting the process:

| Variable | Default | Description |
| :--- | :--- | :--- |
| `PORT` | `3456` | HTTP port for the web dashboard and API. |
| `DASHBOARD_PASSWORD` | `""` (disabled) | Enables HTTP Basic Auth when set to a non-empty string. |

---

## REST API Reference

| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `GET` | `/api/health` | Checks server status and FFmpeg availability. |
| `GET` | `/api/videos` | Lists all uploaded video files with sizes and timestamps. |
| `POST` | `/api/videos/upload` | Uploads a video (`multipart/form-data`, field name `video`). |
| `DELETE` | `/api/videos/:filename` | Deletes a video (blocked if actively streaming). |
| `GET` | `/api/streams` | Lists all configured stream slots, live stats, and redacted logs. |
| `POST` | `/api/streams/start` | Creates/updates a stream slot and starts FFmpeg. |
| `POST` | `/api/streams/:id/stop` | Gracefully stops an active stream slot. |
| `DELETE` | `/api/streams/:id` | Stops and removes a stream slot. |

---

## Project Structure

```text
pulsestream/
├── public/
│   ├── index.html          # Single-page studio layout (Dashboard, Streams, Library)
│   ├── style.css           # Light SaaS theme & responsive styles
│   └── app.js              # Frontend state, upload progress, and live polling
├── videos/                 # Uploaded source videos (gitignored)
├── data/
│   ├── prepared/           # Cached flat-CBR MP4 files (gitignored)
│   └── streams.json        # Saved stream slot configurations (gitignored)
├── .env.example            # Environment variable template
├── .gitignore              # Excludes node_modules, videos, data, and secrets
├── Dockerfile              # Alpine Node.js + FFmpeg container image
├── docker-compose.yml      # Container orchestration with persistent volumes
├── LICENSE                 # MIT License
├── package.json            # Project metadata and dependencies
├── README.md               # Documentation
└── server.js               # Express API server and FFmpeg process manager
```

---

## YouTube Live Notes

- **12-Hour VOD Archive Limit:** YouTube allows streams to run indefinitely (24/7), but broadcasts exceeding **12 hours** are typically not archived as VOD replays. If you want a full replay saved on your channel, uncheck **Infinite 24/7 Loop** so the stream ends cleanly after one playthrough.
- **RTMP vs RTMPS:** If your ISP or network throttles standard RTMP (`port 1935`), switch the platform tab to **YouTube RTMPS** (`rtmps://a.rtmps.youtube.com/live2`, `port 443`).

---

## Troubleshooting

- **`Resumed reading ... after a lag of Xs` / `speed < 1.00x`:**
  - Your upload bandwidth to YouTube is lower than the selected stream bitrate, or the network is throttling port `1935`. Switch to **YouTube RTMPS** and select a lower profile (`480p_1200k` or `720p_2200k`).
- **`FFmpeg Missing` in sidebar:**
  - Ensure `ffmpeg` is installed and accessible in your system `PATH` (`ffmpeg -version`).
- **Stream stops after closing terminal:**
  - Use **PM2** (`npx pm2 start server.js --name pulsestream`) or **Docker Compose** (`docker compose up -d`) so the process stays alive in the background.

---

## License

Released under the [MIT License](LICENSE).
