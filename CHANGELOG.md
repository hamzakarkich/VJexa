# Changelog

All notable changes to VJexa are documented in this file.
This project follows [Semantic Versioning](https://semver.org/).

## [1.0.0] - 2026-12-29 (Stable Release)

Base version promoted to `1.0.0` (rolling CI builds publish as `1.0.<build_number>`, Microsoft Store MSIX as `1.0.<build_number>.0`).

### Highlights
- **Scheduled Timers / Cue List**: Queue up to 20 exact-time (`HH:MM:SS`) or countdown cues for any video, image, or audio clip with `Stop all & Play` (Cut) or `Fade & Play (1s)`, `Loop` off by default, missing-clip safety guards, live `Now` clock readout, `Today`/`Tomorrow` trigger summaries, and safe disarmed `localStorage` persistence across restarts.
- **Native Windows Clock Sync (`GetLocalTime`)**: Added zero-dependency Win32 `kernel32` `GetLocalTime` Tauri command (`get_system_local_time_offset_minutes`) so exact-time cues match the Windows taskbar clock directly and bypass WebView2 `tzdata`/DST mismatches (including `Africa/Casablanca`).
- **Redesigned Mobile Remote Tab**: Upgraded `Settings → Mobile Remote` to a clean 2-column layout with crisp QR code, copyable 6-digit PIN and LAN `ws://` address, 3-step quick setup (Wi-Fi Private / port `8787` Firewall guide), and direct Google Play link (`com.vjexa.app`).
- **Live Visualizer Parity & Diagnostics Polish**: Wired live `Smoothing` updates and logarithmic band resampling for mic/line-in visualizers, shortened top `Hardware decode accel` labels (`Verified (D3D11VA · N active)`) to prevent truncation, added the `GPU` badge for Direct3D 11 compositor, and updated SEO, `llms.txt`, `sitemap.xml`, `README.md`, and `LandingPage.tsx` for v1.0.0.
- **Stable Native Direct3D 11 Stack**: Ships with always-on Direct3D 11 compositing, `d3d11va-mf` zero-copy GPU video decoding, pure-Rust `hap`/`image` decoding, WASAPI audio (`cpal` + `symphonia`) with A/V lip-sync, calibrated `-78 dB` to `-6 dB` Rust FFT visualizers, DirectWrite text, 8-slice projection mapping with Preview Monitor parity, bundled LGPL FFmpeg/ffprobe, optional Spout2/NDI senders, and signed auto-updates (GitHub builds) alongside Microsoft Store MSIX (`9NS7X97V882P`).

## [0.2.2] - 2026-12-27 (Pre-1.0 Development Release)

### New Features
- **Default Native Direct3D 11 Engine (`outputEngine: 'd3d11'`)**: Enabled full native default feature stack in `src-tauri/Cargo.toml` (`hap`, `native-audio`, `native-directwrite`, `d3d11va-mf`, `spout`, `ndi`), with transparent fallback to WebView2 for unsupported layers/GPUs or non-Windows builds.
- **Always-On Offscreen D3D11 & Instant Output Toggle (Phase 1)**: Parks Output Screen 2 without destroying compiled shader passes, textures, or decoders so opening and closing Output is near-instant with zero WebView2 ↔ Native ping-pong.
- **Native DXGI Child HWND Preview Surface (Phase 2)**: Renders Screen 1 preview directly from the shared offscreen D3D11 scene texture with automatic modal/dialog z-order hiding and seamless Preview Mirror fallback.
- **Native WASAPI Audio & Live Visualizers**: Added `cpal` + `symphonia` native audio output, pure-Rust FFT/beat analysis, instanced D3D11 audio visualizers (`waveform`, `bars`, `circle`, `mirror-bars`), Audio React modulation matrix (`audioMod`), and DirectWrite text overlays.
- **Pro Output Mapping & External I/O**: Added up to 8-slice 4-corner homography mapping with soft-edge blending and Test Grid, plus opt-in (off-by-default) Spout2 DXGI and dynamic-load NDI senders.
- **Bundled LGPL FFmpeg/ffprobe**: Windows installers bundle SHA-256 verified static builds from BtbN/FFmpeg-Builds (Portable builds support verified on-demand download from Settings).
- **Native Permission Interception**: Intercepts WebView2 Camera, Microphone, and MIDI permission requests inside Rust (`src-tauri/src/permissions.rs`) so all prompts route through VJexa's dark `PermissionDialog`.

### Improvements & Bug Fixes
- **Rock-solid A/V Lip-Sync**: Bounded native audio ring-buffer prefill to ~180 ms, added `effective_read_frames()` so post-seek `clear()` immediately reflects zero buffered frames, computed played-out `position_ms` across speed and loop wrap, aligned video-backed initial audio start, and added hysteresis/cooldown-guarded drift correction.
- **Playback Stability**: Prevented unexpected WebView2 `<video>` pause/ended resets during mirrored suspend, improved `d3d11va-mf` loop EOF auto-reseek, and hardened per-file fallback to FFmpeg.
- **Settings & FX Parity**: Fixed live `ComputeMode` (`Auto`/`GPU`/`CPU`) switching to re-sync all D3D11 bindings/mapping and preserve playback position, queued `outputMapping` IPC updates cleanly, refreshed Preview Mirror on paused FX/fit/blend edits (`layer_params_visually_differ`), and aligned `RGB Split` / `RGB Split Amt` parity across Preview and Output (with WebGL upload error diagnostics).
- **CI & Distribution**: Separated Microsoft Store MSIX packaging into `.github/workflows/store-msix.yml` (`Microsoft Store`), unified consistent Title Case naming across `Windows Desktop` (`build.yml`), `Microsoft Store` (`store-msix.yml`), and `Android App` (`android.yml`), and switched the rolling `main` release channel to `stable` with automatic `remote-config/vjexa-config.json` version sync.
- **Live Output Mapping in Preview Monitor**: Rendered Corner-Pin warp, slices, soft-edge blending, and Test Grid live inside Screen 1 Preview Monitor with a strict zero double-warp guard when showing post-warp D3D11 Preview Mirror frames.
- **Calibrated Native Music Visualizer FFT**: Replaced linear magnitude/binning in `src-tauri/src/native_engine/fft.rs` with zero-allocation logarithmic musical frequency bands (`30 Hz`–`18 kHz`) and decibel scaling calibrated to `-78 dB`–`-6 dB` with a gentle `+3 dB` high-frequency tilt so loud tracks stay dynamic without ceiling clipping.
- **Live `d3d11va-mf` Telemetry & Hardware Decode Status**: Wired rolling decoder/presented FPS and `compositeDrawMs` measurements for zero-copy `d3d11va-mf` playback, added truthful idle pipeline labels, and unified the top **Hardware decode accel** card in **Settings → Media Engine** with Native Direct3D 11 diagnostics.
- **Update Banner Filtering**: Suppressed redundant same-version self-update announcement banners when comparing against the running app version.

### Known Limitations
- `src-tauri/Cargo.lock` is not yet committed; Windows CI uploads a `Cargo-Lock-Updated` artifact when needed.
- Physical 4× 1080p60 GPU soak testing and SignPath Foundation Authenticode signing remain pending.

## [0.2.1] - 2026-12-23 (Pre-1.0 Development Release)

### Improvements
- **All-release update notifications**: Update checks now query `/releases?per_page=10` to notify users about every published release including stable versions, semver pre-releases, and rolling `nightly` builds (keeping in-app auto-install strictly limited to signed desktop manifests).
- **Complete studio UI/UX polish**: Standardized design tokens from the VJexa logo palette (`#15171b`, `#2fc4d9`, `#f0a43a`), shared `DialogFrame` modal primitive, uniform button/control heights, pinned Preview Monitor, custom dark checkboxes and color pickers, and `color-scheme: dark`.
- **Workspace defaults**: Changed defaults to **Single layer** mode and **Loop unchecked** for newly imported video clips.

### Bug Fixes
- Fixed `Import`, `Folder`, `Text`, and `Camera` buttons to share identical sizing and styling in a uniform 2×2 grid.
- Fixed clip card status text clipping (`Playi`) in **Compact** mode and aligned status labels across all grid sizes.
- Fixed narrow-inspector wrapping on `Blackout` / `Flash` / `Audio`, `Transition style`, `Tap BPM` / `Audio React`, and Layer metadata truncation.
- Fixed `ContextMenu` submenu ellipsis truncation, empty-deck button styles, top-bar project rename button height, and narrow-dialog footer/diagnostics wrapping.

## [0.2.0] - 2026-12-22 (Pre-1.0 Development Release)

### New Features
- Added global **Master Volume** control alongside Master Opacity and Master Mute.
- Added per-layer **Blend Modes** (`Normal`, `Screen`, `Add`, `Multiply`) composited in real time on both preview and secondary output canvases.
- Added customizable clip grid sizes (`Compact`, `Normal`, `Large`) persisted in preferences.
- Added **Project Templates** (`Blank Show`, `Dual-Deck Live Set`, `Club Performance (4 Decks)`, `Single-Layer Switcher`) and **Recent Projects** dialog.
- Added **Autosave & Crash Recovery** banner for restoring unsaved sessions.
- Added **Media Engine** diagnostics tab in Settings reporting runtime environment, live draw timing, error counts, and real `ffmpeg`/`ffprobe` availability.
- Added **Auto-Update & Remote Management System**: official Tauri v2 updater & process plugins (`tauri-plugin-updater`, `tauri-plugin-process`), startup + periodic (6h) checks, Settings → **Updates** Update Center tab, in-app update notification banner with live-session restart confirmation, remote announcements bar, remote policy kill-switch/critical rules (`remote-config/vjexa-config.json`), and `scripts/verify-remote-config.mjs`.
- Added one-click **Relink** badge on missing clip cards plus `Stop active layer` and `Relink missing file` actions in the clip context menu.
- Wired native Tauri v2 desktop file pickers, folder scanning, `ffprobe` probing, `ffmpeg` thumbnailing, atomic JSON saving, and missing-file existence checks into `App.tsx`.
- Added Vitest automated unit test suite (`tests/media.test.ts`, `tests/shortcuts.test.ts`, `tests/playbackEngine.test.ts`, `tests/updater.test.ts`), Rust unit tests in `src-tauri/`, and `scripts/check-version.mjs`.
- Upgraded GitHub Actions workflow with version checks, remote config validation, automated tests, Rust tests, conditional signed Windows x64 updater artifacts (`latest.json` + `.sig` when signing secrets are set), MSI/NSIS/portable staging, SHA256 checksums, and tagged GitHub Releases.
- Added `CHANGELOG.md`, `TESTING.md`, `CONTRIBUTING.md`, `RELEASE.md`, and `UPDATE_GUIDE.md`.

### Bug Fixes
- Unified Tauri/browser scene sync event name (`vjexa-scene-sync`) between `src/lib/tauriBridge.ts` and `src-tauri/src/lib.rs`.
- Fixed crossfade transitions to fade **out** outgoing layers smoothly using smoothstep easing and broadcast throttled snapshots to `RemoteOutputWindow`.
- Fixed `RemoteOutputWindow` seeking `video.currentTime` before `loadedmetadata` fired, and added `Escape` key dismissal.
- Fixed `PlaybackEngine` event listener leaks via per-layer `AbortController` cleanup.
- Fixed unconditional `crossOrigin="anonymous"` breaking local `blob:` / `asset:` media URLs.
- Fixed `SceneCanvas` burning 60 fps `requestAnimationFrame` while idle/paused (now runs rAF only during active video playback or fades).
- Fixed dirty-state tracking to include `parallel`, `masterOpacity`, `masterVolume`, `masterMute`, and `fadeMs`.
- Fixed Windows console window flicker on `ffmpeg`/`ffprobe` invocations via `CREATE_NO_WINDOW`.
- Fixed `generate_thumbnail` failing on videos shorter than 1 second by falling back from `-ss 1` to `-ss 0`.
- Fixed `save_project_file` atomic writes to create parent directories, validate `.json` extensions, and safely overwrite on Windows.
- Fixed `open_output_window` to reuse/reposition an existing output window cleanly instead of racing destroy/create.
- Hardened Tauri CSP in `src-tauri/tauri.conf.json` and added Windows installer metadata.
- Aligned previously mismatched versions (`package.json` `1.0.0`, `Cargo.toml` `2.0.0`, `tauri.conf.json` `2.0.0`) to honest pre-1.0 version `0.2.0`.

### Known Limitations
- Video compositing currently runs on HTML5/WebView2 Canvas2D rather than a native `libmpv` or FFmpeg GPU shader engine.
- Hardware acceleration is not verified across GPUs/drivers.
- Rust compilation, Windows MSI/NSIS/portable packaging, and multi-monitor hardware testing must be executed on Windows or via the GitHub Actions `windows-latest` workflow.

### Build Artifacts (via GitHub Actions on `v0.2.0` tag)
- `VJexa_0.2.0_x64-setup.exe` (NSIS installer)
- `VJexa_0.2.0_x64_en-US.msi` (MSI installer)
- `VJexa_0.2.0_x64_portable.exe` (standalone executable; requires WebView2 Runtime)
- `SHA256SUMS.txt`
