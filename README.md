<p align="center">
  <img src="./src-tauri/icons/icon.png" width="96" height="96" alt="VJexa logo" />
</p>

<h1 align="center">VJexa</h1>

**Current version:** `1.0.0` (Stable release · rolling CI builds `1.0.<build_number>`)

VJexa is a free, open-source multi-layer live visual performance (VJ) application for Windows built with **React 19**, **TypeScript**, **Vite 6**, **Tailwind CSS v4**, **Tauri v2**, and a **native Rust + Direct3D 11 engine**.

<p align="center">
  <strong><a href="https://apps.microsoft.com/detail/9NS7X97V882P">Microsoft Store</a></strong> ·
  <strong><a href="https://play.google.com/store/apps/details?id=com.vjexa.app">Android Remote (Google Play)</a></strong> ·
  <strong><a href="https://github.com/hamzakarkich/VJexa/releases/tag/stable">GitHub Releases (Setup / MSI / Portable)</a></strong> ·
  <a href="./LICENSE">MIT License</a> ·
  <a href="https://ko-fi.com/hamzakarkich">Support on Ko-fi</a>
</p>

<p align="center">
  <img src="./public/store-screenshots/01-studio-workspace.png" alt="VJexa Windows Desktop studio workspace" width="100%" />
</p>

> **Media Engine Status:** VJexa `1.0.0` defaults to the **always-on Native Direct3D 11 engine** on Windows (`d3d11va-mf` zero-copy GPU video decoding with per-file FFmpeg fallback, pure-Rust `hap`/`image` decoding, WASAPI native audio via `cpal` + `symphonia`, DirectWrite text, instanced GPU visualizers, live rolling FPS/draw-time telemetry, and 8-slice projection mapping). Output Screen 2 parks cleanly for instant Show/Hide reuse, and Screen 1 supports a native DXGI child HWND preview surface with automatic JPEG Preview Mirror fallback and live `Output Mapping` parity. Unsupported layers (camera, animated `.gif`, URL-only streams) or non-Windows/browser builds transparently fall back to **WebView2 WebGL / Canvas2D**. See [Known Limitations](#known-limitations).

---

## Features

- **Always-on native D3D11 engine**: Single offscreen Direct3D 11 compositor stays warm while Output Screen 2 is closed for instant open/close switching, zero-lag audio/video continuity, and 1:1 FX parity between Preview Monitor and Output Screen 2.
- **Native preview surface**: DXGI child HWND preview inside Screen 1 (hiding cleanly behind modals/dialogs) with automatic fallback to Preview Mirror.
- **Multi-layer compositing & effects**: Simultaneous video, still image, DirectWrite text, live audio visualizer, and camera layers with z-order, opacity, blend modes (`Normal`, `Screen`, `Add`, `Multiply`), loop, speed, mute, volume, transforms (position/scale/rotation/mirror), and GPU effects (`Brightness`, `Contrast`, `Saturation`, `Hue Shift`, `Vignette`, `RGB Split`, `Blur`, `Invert`).
- **Audio React & visualizers**: Live music-clip and mic/line-in/stereo-mix FFT analysis (`waveform`, `bars`, `circle`, `mirror-bars`) using a calibrated dB-scale, logarithmic musical-band, zero-allocation native Rust FFT (`-78 dB` to `-6 dB`) plus per-layer **Audio Mod** matrix (`bass`, `mid`, `high`, `energy`, `beat` driving opacity, scale, rotation, hue shift, and RGB split).
- **Native WASAPI audio & A/V lip-sync**: `cpal` + `symphonia` playback with low-latency (~180 ms) ring-buffer prefill, speed-aware resampling, accurate played-out position tracking across seek/loop wrap, and hysteresis-guarded A/V drift correction.
- **Pro output & mapping**: Secondary display picker, borderless fullscreen, Always on Top toggle, `Fit`/`Fill` scaling, resolution presets (720p–4K, square, portrait), up to **8 projection-mapping slices** with 4-corner warp, soft-edge gamma, flip, bypass, built-in **Test Grid**, and live **Preview Monitor** mapping parity (with zero double-warp on post-warp D3D11 Preview Mirror frames), plus **Blackout**, **Flash**, and **Stop & Blackout**.
- **Diagnostics & performance controls**: Live rolling `d3d11va-mf` decoder/presented FPS and composite draw-time diagnostics with consistent Hardware decode status, `Cut` / `0.25 s`–`3.0 s` transitions (`crossfade`, `dip-to-black`, `wipe`, `additive`), `Auto` / `GPU` / `CPU (WARP)` compute modes, `Auto` / `Low-End PC` / `High Quality` profiles, and **Eco Preview while Output is open**.
- **Scheduled Timers / Cue List**: Schedule up to **20** exact-time (`HH:MM:SS`) or countdown cues for any video, image, or audio clip with `Stop all & Play` (Cut) or `Fade & Play (1s)`, `Loop` off by default, missing-clip safety guards, and safe disarmed persistence across restarts. On Windows, exact-time cues read the PC clock directly via Win32 `GetLocalTime` to stay accurate across time zones and DST changes.
- **Decks, projects & control**: Unlimited decks, drag-and-drop reordering, project templates, recent projects, JSON v2 save/load (with legacy v1 import), atomic disk saves, autosave & crash recovery, missing-media relinking, remappable shortcuts (reserved `1–9` triggers), MIDI learn, custom dark permission dialogs (Camera/Mic/MIDI), and **Mobile Remote** control via the companion [Android app on Google Play](https://play.google.com/store/apps/details?id=com.vjexa.app).
- **External video I/O (off by default)**: Optional **Spout2** DXGI sender and **NDI** sender (dynamic load of user-installed NDI runtime DLL; no proprietary NDI binaries bundled).
- **Auto-updates & remote policy**: Settings → **Updates** Update Center powered by Tauri v2 updater (`tauri-plugin-updater` + `tauri-plugin-process`) and strictly validated HTTPS config (`remote-config/vjexa-config.json`).

---

## Technology Stack

- **Frontend:** React 19, TypeScript 5.7, Vite 6, Tailwind CSS 4, Lucide icons, WebGL/Canvas2D fallback
- **Desktop & Native Engine:** Tauri v2 (Rust), Direct3D 11 / DXGI / Direct2D / DirectWrite (`windows` crate), `d3d11va-mf` Media Foundation HW decode, `cpal` + `symphonia` (WASAPI audio), `image` (still images), pure-Rust `hap` decoder, `webview2-com`, `reqwest` (`rustls-tls`), `sha2`, `zip`, `walkdir`
- **Bundled Media Tools (Windows installers):** Static LGPL v2.1+ `ffmpeg.exe` and `ffprobe.exe` from [BtbN/FFmpeg-Builds](https://github.com/BtbN/FFmpeg-Builds) (Portable builds can download SHA-256 verified binaries via Settings)
- **Mobile Remote:** Capacitor Android wrapper ([Google Play](https://play.google.com/store/apps/details?id=com.vjexa.app)) + local WebSocket/HTTP server (`src-tauri/src/remote_server.rs`, port `8787`, QR/PIN pairing)
- **Testing:** Vitest + jsdom (`29` frontend suites), `cargo test` (Rust backend on Windows CI)

---

## Development Setup

### Prerequisites

- **Node.js 22+** and **npm**
- For desktop builds: **Rust stable**, **Visual Studio Build Tools (C++ workload)**, and **WebView2 Runtime** (preinstalled on Windows 11 and modern Windows 10)

### Run web preview

```bash
npm install
npm run dev
```

The app runs at `http://localhost:3000`.

### Verify version, remote config, types, tests, and build

```bash
npm run verify
```

Individual commands:

```bash
npm run check:version         # Ensures package.json, Cargo.toml, tauri.conf.json & APP_VERSION match
npm run check:remote-config   # Validates remote-config/vjexa-config.json schema & URL allowlist
npm run lint                  # TypeScript check (tsc --noEmit)
npm test                      # Automated Vitest suite (29 files)
npm run build                 # Production Vite bundle in dist/
```

---

## Windows Desktop Build

Run from Windows PowerShell (not WSL):

```powershell
npm install
npm run tauri:dev     # Live desktop development window
npm run tauri:build   # Produces NSIS installer, MSI installer, and vjexa.exe
```

Build outputs:
- `src-tauri/target/release/bundle/nsis/*.exe` — NSIS installer (current-user mode)
- `src-tauri/target/release/bundle/msi/*.msi` — MSI installer
- `src-tauri/target/release/vjexa.exe` — Standalone executable (requires WebView2 Runtime on target Windows machine)

Rust backend unit tests:

```powershell
cd src-tauri
cargo test
```

---

## CI Workflows

- **Windows Desktop** (`.github/workflows/build.yml`) — Web verification, Windows installers (`Setup`, `MSI`, `Portable`), optional feature checks, updater metadata, SignPath signing integration, and GitHub Releases.
- **Microsoft Store** (`.github/workflows/store-msix.yml`) — Standalone MSIX build with bundled verified LGPL FFmpeg, Store icon generation, and optional Partner Center submission.
- **Android App** (`.github/workflows/android.yml`) — Capacitor Android APK/AAB build, signing, and optional Google Play upload.

---

## Documentation

- [CHANGELOG.md](./CHANGELOG.md) — Release notes and version history
- [CODE_SIGNING_POLICY.md](./CODE_SIGNING_POLICY.md) — SignPath Foundation signing policy and verification steps

---

## Troubleshooting

- **Video stutters on older/integrated GPU:** Switch **Settings → Media Engine → Compute Mode** to `CPU` (WARP) or **Performance Mode** to `Low-End PC`, and enable **Eco Preview while Output is open**.
- **Unsupported codec or audio track error:** Hardware `d3d11va-mf` and Symphonia WASAPI automatically fall back per-file to FFmpeg / WebView2 when an unsupported format is detected (e.g., exotic audio codecs). H.264/AAC `.mp4` and HAP `.mov` offer the smoothest playback.
- **Missing media after moving a project file:** Use the **Relink** badge on any missing clip card or right-click → **Relink missing file**.
- **Output window opens on the wrong monitor:** Select the desired display in **Output Controls**, close output, and click **Open Output** again.
- **NDI sender unavailable:** Install the official NDI Runtime (`Processing.NDI.Lib.x64.dll`); VJexa loads it dynamically and bundles no proprietary NDI binaries.

---

## Known Limitations

- Rust compilation, Windows installer packaging, multi-monitor hardware placement, and physical 4× 1080p60 GPU soak testing require Windows hardware or the GitHub Actions `windows-latest` runner.
- `src-tauri/Cargo.lock` is not yet committed in the repository (CI currently uploads an updated `Cargo-Lock-Updated` artifact when needed).
- Live camera layers, animated `.gif` images, and non-local/URL-only streams render via the WebView2 fallback path rather than native D3D11.
- In browser preview mode, `blob:` object URLs do not persist across reloads (native desktop mode persists absolute disk paths).
- SignPath Foundation Authenticode signing is currently pending approval.

---

## Code Signing & License

- **License:** [MIT License](./LICENSE) (bundled static `ffmpeg.exe` / `ffprobe.exe` binaries in Windows installers are LGPL v2.1+ from [BtbN/FFmpeg-Builds](https://github.com/BtbN/FFmpeg-Builds)).
- **Code Signing Policy:** See [CODE_SIGNING_POLICY.md](./CODE_SIGNING_POLICY.md).
- Free code signing provided by [SignPath.io](https://signpath.io/), certificate by [SignPath Foundation](https://signpath.org/). *(Status: Pending approval.)*

---

## Support VJexa

VJexa is free and open source. If it helps your live shows, you can support ongoing development on [Ko-fi](https://ko-fi.com/hamzakarkich).
