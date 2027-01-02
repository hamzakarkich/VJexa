#[allow(dead_code)]
mod native_engine;
mod permissions;
mod playback;
mod remote_server;

use base64::Engine as _;
use native_engine::decoder::{DecoderCommand, DecoderStatus};
use native_engine::{EngineBackend, NativeEngineManager, NativeEngineStatus};
use playback::{EngineSnapshot, PlaybackState};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use tauri::window::Color;
use tauri::{AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindowBuilder};
use walkdir::WalkDir;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const VIDEO_EXTS: &[&str] = &["mp4", "mov", "avi", "mkv", "webm", "wmv", "m4v"];
const IMAGE_EXTS: &[&str] = &["jpg", "jpeg", "png", "webp", "bmp", "gif"];
const AUDIO_EXTS: &[&str] = &["mp3", "wav", "flac", "ogg", "m4a", "aac"];
const SCENE_SYNC_EVENT: &str = "vjexa-scene-sync";
const FFMPEG_INSTALL_PROGRESS_EVENT: &str = "vjexa-ffmpeg-install-progress";
const MAX_PROJECT_BYTES: u64 = 50 * 1024 * 1024;
const MAX_PREFERENCES_BYTES: u64 = 1 * 1024 * 1024;
const MAX_WINDOW_STATE_BYTES: u64 = 64 * 1024;
const MIN_MAIN_WINDOW_WIDTH: u32 = 1120;
const MIN_MAIN_WINDOW_HEIGHT: u32 = 680;
const MAX_MAIN_WINDOW_WIDTH: u32 = 15_360;
const MAX_MAIN_WINDOW_HEIGHT: u32 = 8_640;
const DEFAULT_MAIN_WINDOW_WIDTH: u32 = 1440;
const DEFAULT_MAIN_WINDOW_HEIGHT: u32 = 860;
const WINDOW_STATE_FILE: &str = "window-state.json";
const LAST_SESSION_FILE: &str = "last-session.json";
const WINDOW_STATE_DEBOUNCE_MS: u64 = 350;
const MAX_SCAN_ENTRIES: usize = 10_000;
const ALLOWED_UPDATER_HOSTS: &[&str] = &[
    "github.com",
    "api.github.com",
    "raw.githubusercontent.com",
    "objects.githubusercontent.com",
];

static TEMP_FILE_COUNTER: AtomicU64 = AtomicU64::new(0);
static FFMPEG_INSTALL_IN_PROGRESS: AtomicBool = AtomicBool::new(false);

struct FfmpegInstallGuard;

impl Drop for FfmpegInstallGuard {
    fn drop(&mut self) {
        FFMPEG_INSTALL_IN_PROGRESS.store(false, Ordering::Release);
    }
}

#[derive(Debug, Serialize)]
pub struct MonitorInfo {
    pub id: String,
    pub name: String,
    pub width: u32,
    pub height: u32,
    pub x: i32,
    pub y: i32,
    #[serde(rename = "scaleFactor")]
    pub scale_factor: f64,
    #[serde(rename = "isPrimary")]
    pub is_primary: bool,
}

#[derive(Debug, Serialize)]
pub struct NativeMediaEntry {
    pub path: String,
    pub name: String,
    pub folder: String,
    pub extension: String,
    pub media_type: String,
    pub size_bytes: u64,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct NativeProbeResult {
    pub width: u32,
    pub height: u32,
    pub duration_sec: f64,
    pub codec: Option<String>,
    pub has_audio: bool,
}

#[derive(Debug, Serialize)]
pub struct EngineCapabilitiesResult {
    pub ffmpeg_available: bool,
    pub ffmpeg_version: Option<String>,
    pub ffmpeg_source: String,
    pub ffmpeg_path: Option<String>,
    pub ffprobe_available: bool,
    pub ffprobe_version: Option<String>,
    pub ffprobe_source: String,
    pub ffprobe_path: Option<String>,
    pub app_managed_dir: Option<String>,
    pub can_auto_install: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct FfmpegInstallProgress {
    pub stage: String,
    pub percent: u8,
    pub message: String,
}

#[derive(Debug, Serialize)]
pub struct FfmpegInstallResult {
    pub installed: bool,
    pub ffmpeg_path: String,
    pub ffprobe_path: String,
    pub archive_name: String,
    pub sha256: String,
    pub license_note: String,
}

#[derive(Debug, Serialize)]
pub struct UpdaterStatusResult {
    pub configured: bool,
    pub endpoint: Option<String>,
    pub current_version: String,
    pub reason: Option<String>,
    pub is_store_build: bool,
}

fn is_allowed_https_updater_url(raw: &str) -> bool {
    let Some(rest) = raw.strip_prefix("https://") else {
        return false;
    };
    let authority = rest.split(&['/', '?', '#'][..]).next().unwrap_or("");
    if authority.is_empty() || authority.contains('@') || authority.contains('\\') {
        return false;
    }
    let host = match authority.split_once(':') {
        Some((h, port)) => {
            if port.is_empty()
                || !port.bytes().all(|b| b.is_ascii_digit())
                || !matches!(port.parse::<u16>(), Ok(1..=65535))
            {
                return false;
            }
            h
        }
        None => authority,
    };
    ALLOWED_UPDATER_HOSTS.contains(&host.to_ascii_lowercase().as_str())
}

fn read_updater_config(app: &AppHandle) -> (bool, Option<String>, Option<String>) {
    if cfg!(feature = "msix-store") {
        return (
            false,
            None,
            Some("Updates are managed automatically by the Microsoft Store.".into()),
        );
    }
    let plugins = &app.config().plugins.0;
    let Some(updater) = plugins.get("updater") else {
        return (
            false,
            None,
            Some("Updater plugin configuration is missing from tauri.conf.json.".into()),
        );
    };
    let pubkey = updater
        .get("pubkey")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .unwrap_or_default();
    let endpoints: Vec<String> = updater
        .get("endpoints")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(|s| s.trim().to_string()))
                .collect()
        })
        .unwrap_or_default();
    let first_endpoint = endpoints.first().cloned();

    if pubkey.is_empty() {
        return (
            false,
            first_endpoint,
            Some("Update signing public key is not configured for this build.".into()),
        );
    }
    if endpoints.is_empty() {
        return (
            false,
            None,
            Some("No HTTPS updater endpoint is configured.".into()),
        );
    }
    for url in &endpoints {
        if !is_allowed_https_updater_url(url) {
            return (
                false,
                Some(url.clone()),
                Some("Updater endpoint must use HTTPS on an allowed GitHub host.".into()),
            );
        }
    }

    (true, first_endpoint, None)
}

#[tauri::command]
fn get_updater_status(app: AppHandle) -> UpdaterStatusResult {
    let (configured, endpoint, reason) = read_updater_config(&app);
    UpdaterStatusResult {
        configured,
        endpoint,
        current_version: app.package_info().version.to_string(),
        reason,
        is_store_build: cfg!(feature = "msix-store"),
    }
}

fn hidden_command(program: &str) -> Command {
    #[cfg(windows)]
    {
        // Prevent console window flicker over live VJ output on Windows
        let mut cmd = Command::new(program);
        cmd.creation_flags(CREATE_NO_WINDOW);
        cmd
    }
    #[cfg(not(windows))]
    {
        Command::new(program)
    }
}

fn classify_extension(path: &Path) -> Option<(&'static str, String)> {
    let ext = path.extension()?.to_str()?.to_lowercase();
    if VIDEO_EXTS.contains(&ext.as_str()) {
        Some(("video", format!(".{}", ext)))
    } else if IMAGE_EXTS.contains(&ext.as_str()) {
        Some(("image", format!(".{}", ext)))
    } else if AUDIO_EXTS.contains(&ext.as_str()) {
        Some(("audio", format!(".{}", ext)))
    } else {
        None
    }
}

pub(crate) fn strip_windows_verbatim_str(raw: &str) -> String {
    if let Some(rest) = raw.strip_prefix("\\\\?\\UNC\\") {
        format!("\\\\{}", rest)
    } else if let Some(rest) = raw.strip_prefix("\\\\?\\") {
        let bytes = rest.as_bytes();
        if bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && (bytes[2] == b'\\' || bytes[2] == b'/')
        {
            rest.to_string()
        } else {
            raw.to_string()
        }
    } else {
        raw.to_string()
    }
}

fn canonicalize_allowed_media_file(path: &Path) -> Option<PathBuf> {
    if !path.is_file() || classify_extension(path).is_none() {
        return None;
    }
    let canonical = fs::canonicalize(path).ok()?;
    if !canonical.is_file() || classify_extension(&canonical).is_none() {
        return None;
    }
    Some(canonical)
}

fn allow_media_file_in_asset_scope(app: &AppHandle, path: &Path) {
    if let Some(canonical) = canonicalize_allowed_media_file(path) {
        let normalized_str = strip_windows_verbatim_str(&canonical.to_string_lossy());
        let normalized = PathBuf::from(&normalized_str);
        let scope = app.asset_protocol_scope();
        let _ = scope.allow_file(&normalized);
        if normalized != canonical {
            let _ = scope.allow_file(&canonical);
        }
    }
}

fn validate_json_path(file_path: &str) -> Result<PathBuf, String> {
    let trimmed = file_path.trim();
    if trimmed.is_empty() {
        return Err("Project file path cannot be empty.".into());
    }
    let path = PathBuf::from(trimmed);
    let is_json = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.eq_ignore_ascii_case("json"))
        .unwrap_or(false);
    if !is_json {
        return Err("Project file must have a .json extension.".into());
    }
    Ok(path)
}

fn probe_tool_version(program: &str) -> (bool, Option<String>) {
    match hidden_command(program).arg("-version").output() {
        Ok(out) if out.status.success() => {
            let text = String::from_utf8_lossy(&out.stdout);
            let first = text.lines().next().map(|l| l.trim().to_string());
            (true, first)
        }
        _ => (false, None),
    }
}

fn resolve_app_managed_ffmpeg_dir(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .app_local_data_dir()
        .ok()
        .map(|d| d.join("runtime").join("ffmpeg"))
}

fn discover_runtime_tools_for_app(app: &AppHandle) -> native_engine::runtime::RuntimeToolPaths {
    let managed = resolve_app_managed_ffmpeg_dir(app);
    native_engine::runtime::discover_runtime_tools_with_dir(managed.as_deref())
}

#[tauri::command]
async fn check_engine_capabilities(app: AppHandle) -> Result<EngineCapabilitiesResult, String> {
    let managed = resolve_app_managed_ffmpeg_dir(&app);
    tauri::async_runtime::spawn_blocking(move || {
        let tools = native_engine::runtime::discover_runtime_tools_with_dir(managed.as_deref());
        let (ffmpeg_available, ffmpeg_version) = match tools.ffmpeg.path.as_deref() {
            Some(p) => probe_tool_version(p),
            None => (false, None),
        };
        let (ffprobe_available, ffprobe_version) = match tools.ffprobe.path.as_deref() {
            Some(p) => probe_tool_version(p),
            None => (false, None),
        };
        EngineCapabilitiesResult {
            ffmpeg_available,
            ffmpeg_version,
            ffmpeg_source: tools.ffmpeg.source.as_str().to_string(),
            ffmpeg_path: tools.ffmpeg.path,
            ffprobe_available,
            ffprobe_version,
            ffprobe_source: tools.ffprobe.source.as_str().to_string(),
            ffprobe_path: tools.ffprobe.path,
            app_managed_dir: tools.app_managed_dir,
            can_auto_install: cfg!(windows),
        }
    })
    .await
    .map_err(|e| format!("Capability probe task failed: {}", e))
}

fn emit_ffmpeg_progress(app: &AppHandle, stage: &str, percent: u8, message: &str) {
    let _ = app.emit(
        FFMPEG_INSTALL_PROGRESS_EVENT,
        FfmpegInstallProgress {
            stage: stage.to_string(),
            percent: percent.min(100),
            message: message.to_string(),
        },
    );
}

#[tauri::command]
async fn install_ffmpeg_runtime(
    app: AppHandle,
    state: tauri::State<'_, NativeEngineManager>,
) -> Result<FfmpegInstallResult, String> {
    if !cfg!(windows) {
        return Err(
            "Automatic FFmpeg installation targets Windows x64. Install ffmpeg and ffprobe with your system package manager on this platform."
                .to_string(),
        );
    }
    if FFMPEG_INSTALL_IN_PROGRESS
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        return Err("FFmpeg installation is already in progress.".to_string());
    }
    let _install_guard = FfmpegInstallGuard;

    let managed_dir = resolve_app_managed_ffmpeg_dir(&app)
        .ok_or_else(|| "Could not resolve app local data directory for FFmpeg runtime.".to_string())?;
    fs::create_dir_all(&managed_dir)
        .map_err(|e| format!("Could not create runtime directory: {}", e))?;

    emit_ffmpeg_progress(&app, "resolving", 5, "Checking verified LGPL FFmpeg release...");

    let client = native_engine::runtime::build_safe_download_client()?;

    let (zip_url, archive_name, expected_sha256) =
        if let Some((pinned_url, pinned_sha)) = native_engine::runtime::compile_time_pinned_ffmpeg() {
            let name = pinned_url
                .rsplit('/')
                .next()
                .unwrap_or("ffmpeg-win64-lgpl.zip")
                .to_string();
            (pinned_url, name, pinned_sha)
        } else {
            let manifest_url = native_engine::runtime::DEFAULT_FFMPEG_CHECKSUMS_URL;
            if !native_engine::runtime::is_allowed_ffmpeg_download_url(manifest_url) {
                return Err("Checksum URL is not on the allowed HTTPS host list.".to_string());
            }
            let manifest_resp = client
                .get(manifest_url)
                .send()
                .await
                .map_err(|e| format!("Failed to fetch FFmpeg checksums: {}", e))?
                .error_for_status()
                .map_err(|e| format!("FFmpeg checksums server error: {}", e))?;
            let manifest_bytes = manifest_resp
                .bytes()
                .await
                .map_err(|e| format!("Failed to read FFmpeg checksums: {}", e))?;
            if manifest_bytes.len() > native_engine::runtime::MAX_CHECKSUMS_BYTES {
                return Err("FFmpeg checksums manifest exceeded safety limit.".to_string());
            }
            let manifest_text = String::from_utf8_lossy(&manifest_bytes);
            let (name, hash) = native_engine::runtime::select_lgpl_win64_from_checksums(&manifest_text)
                .ok_or_else(|| {
                    "Could not find a verified static Windows x64 LGPL FFmpeg build in checksums.sha256."
                        .to_string()
                })?;
            let url = format!("{}/{}", native_engine::runtime::DEFAULT_FFMPEG_RELEASE_TAG_BASE, name);
            if !native_engine::runtime::is_allowed_ffmpeg_download_url(&url) {
                return Err("Resolved FFmpeg download URL was rejected by host policy.".to_string());
            }
            (url, name, hash)
        };

    emit_ffmpeg_progress(
        &app,
        "downloading",
        10,
        &format!("Downloading {}...", archive_name),
    );

    let mut resp = client
        .get(&zip_url)
        .send()
        .await
        .map_err(|e| format!("Failed to download FFmpeg archive: {}", e))?
        .error_for_status()
        .map_err(|e| format!("FFmpeg download server error: {}", e))?;

    let total_len = resp.content_length().unwrap_or(0);
    if total_len > native_engine::runtime::MAX_DOWNLOAD_ARCHIVE_BYTES {
        return Err("FFmpeg download archive exceeded safety size limit.".to_string());
    }

    let seq = TEMP_FILE_COUNTER.fetch_add(1, Ordering::Relaxed);
    let tmp_zip = managed_dir.join(format!(".ffmpeg_dl_{}_{}.zip.tmp", std::process::id(), seq));

    let download_res: Result<(), String> = async {
        let mut out = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_zip)
            .map_err(|e| format!("Could not create temp archive file: {}", e))?;
        let mut downloaded: u64 = 0;
        let mut last_pct: u8 = 10;
        while let Some(chunk) = resp
            .chunk()
            .await
            .map_err(|e| format!("Download interrupted: {}", e))?
        {
            downloaded = downloaded.saturating_add(chunk.len() as u64);
            if downloaded > native_engine::runtime::MAX_DOWNLOAD_ARCHIVE_BYTES {
                return Err("FFmpeg download exceeded safety size limit.".to_string());
            }
            out.write_all(&chunk)
                .map_err(|e| format!("Could not write temp archive: {}", e))?;
            if total_len > 0 {
                let pct = (10u64 + (downloaded.saturating_mul(65) / total_len)).min(75) as u8;
                if pct >= last_pct.saturating_add(5) || pct == 75 {
                    last_pct = pct;
                    emit_ffmpeg_progress(
                        &app,
                        "downloading",
                        pct,
                        &format!("Downloading FFmpeg ({}%)...", pct),
                    );
                }
            }
        }
        out.sync_all()
            .map_err(|e| format!("Could not flush downloaded archive: {}", e))?;
        Ok(())
    }
    .await;

    if let Err(err) = download_res {
        let _ = fs::remove_file(&tmp_zip);
        emit_ffmpeg_progress(&app, "error", 0, &err);
        return Err(err);
    }

    emit_ffmpeg_progress(&app, "verifying", 80, "Verifying SHA-256 checksum...");

    let tmp_zip_verify = tmp_zip.clone();
    let expected_clone = expected_sha256.clone();
    let managed_extract = managed_dir.clone();
    let extracted_res = tauri::async_runtime::spawn_blocking(move || {
        let actual_hex = native_engine::runtime::compute_file_sha256_hex(&tmp_zip_verify)?;
        native_engine::runtime::verify_sha256_digest(&actual_hex, &expected_clone)?;
        let extracted = native_engine::runtime::extract_ffmpeg_binaries_from_zip(
            &tmp_zip_verify,
            &managed_extract,
        )?;
        Ok::<_, String>((actual_hex, extracted))
    })
    .await
    .map_err(|e| format!("FFmpeg verification task failed: {}", e))
    .and_then(|r| r);

    let _ = fs::remove_file(&tmp_zip);

    let (verified_sha256, extracted) = match extracted_res {
        Ok(val) => val,
        Err(err) => {
            emit_ffmpeg_progress(&app, "error", 0, &err);
            return Err(err);
        }
    };

    emit_ffmpeg_progress(&app, "finalizing", 95, "Updating runtime discovery...");

    let managed_refresh = managed_dir.clone();
    let _ = state.refresh_after_runtime_install(&managed_refresh);

    emit_ffmpeg_progress(&app, "ready", 100, "FFmpeg runtime installed and ready.");

    Ok(FfmpegInstallResult {
        installed: true,
        ffmpeg_path: extracted.ffmpeg_path,
        ffprobe_path: extracted.ffprobe_path,
        archive_name,
        sha256: verified_sha256,
        license_note: native_engine::runtime::DEFAULT_FFMPEG_LICENSE_NOTE.to_string(),
    })
}

#[tauri::command]
fn list_monitors(app: AppHandle) -> Result<Vec<MonitorInfo>, String> {
    let primary_key = app
        .primary_monitor()
        .ok()
        .flatten()
        .map(|m| {
            let pos = m.position();
            let size = m.size();
            (pos.x, pos.y, size.width, size.height, m.name().cloned())
        });

    let monitors = app
        .available_monitors()
        .map_err(|e| format!("Failed to enumerate monitors: {}", e))?;

    let result = monitors
        .into_iter()
        .enumerate()
        .map(|(idx, m)| {
            let raw_name = m.name().cloned();
            let name = raw_name
                .clone()
                .unwrap_or_else(|| format!("Display {}", idx + 1));
            let pos = m.position();
            let size = m.size();
            let key = (pos.x, pos.y, size.width, size.height, raw_name);
            let is_primary = primary_key.as_ref() == Some(&key);
            MonitorInfo {
                id: format!("monitor_{}", idx),
                name,
                width: size.width,
                height: size.height,
                x: pos.x,
                y: pos.y,
                scale_factor: m.scale_factor(),
                is_primary,
            }
        })
        .collect();

    Ok(result)
}

fn resolve_target_monitor_index(
    monitor_count: usize,
    selected_idx: usize,
    primary_idx: Option<usize>,
) -> Option<usize> {
    if monitor_count == 0 {
        return None;
    }
    if selected_idx < monitor_count {
        return Some(selected_idx);
    }
    if let Some(p) = primary_idx {
        if p < monitor_count {
            return Some(p);
        }
    }
    Some(0)
}

fn find_primary_monitor_index(
    app: &AppHandle,
    monitors: &[tauri::Monitor],
) -> Option<usize> {
    let primary = app.primary_monitor().ok().flatten()?;
    let p_pos = primary.position();
    let p_size = primary.size();
    let p_name = primary.name();
    monitors.iter().position(|m| {
        m.position().x == p_pos.x
            && m.position().y == p_pos.y
            && m.size().width == p_size.width
            && m.size().height == p_size.height
            && m.name() == p_name
    })
}

#[cfg(windows)]
fn apply_output_topmost_noactivate(
    win: &tauri::WebviewWindow,
    always_on_top: bool,
    pos: Option<(i32, i32, u32, u32)>,
) {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::{
        SetWindowPos, HWND_NOTOPMOST, HWND_TOPMOST, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE,
        SWP_SHOWWINDOW,
    };

    if let Ok(raw_hwnd) = win.hwnd() {
        let hwnd = HWND(raw_hwnd.0 as usize as *mut std::ffi::c_void);
        let insert_after = if always_on_top {
            HWND_TOPMOST
        } else {
            HWND_NOTOPMOST
        };
        let (x, y, w, h, flags) = if let Some((px, py, pw, ph)) = pos {
            (
                px,
                py,
                pw.max(320) as i32,
                ph.max(180) as i32,
                SWP_NOACTIVATE | SWP_SHOWWINDOW,
            )
        } else {
            (
                0,
                0,
                0,
                0,
                SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW,
            )
        };
        unsafe {
            let _ = SetWindowPos(hwnd, insert_after, x, y, w, h, flags);
        }
    }
}

#[tauri::command]
async fn open_output_window(
    app: AppHandle,
    monitor_id: String,
    width: u32,
    height: u32,
    fullscreen: bool,
    always_on_top: Option<bool>,
) -> Result<(), String> {
    let topmost = always_on_top.unwrap_or(true);
    let monitors = app
        .available_monitors()
        .map_err(|e| format!("Could not read monitors: {}", e))?;

    let selected_idx = monitor_id
        .strip_prefix("monitor_")
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(0);
    let primary_idx = find_primary_monitor_index(&app, &monitors);
    let target = resolve_target_monitor_index(monitors.len(), selected_idx, primary_idx)
        .and_then(|i| monitors.get(i));

    // Reuse existing output window cleanly instead of racing destroy/create in WebView2
    if let Some(existing) = app.get_webview_window("output") {
        let _ = existing.unminimize();
        let _ = existing.set_fullscreen(false);
        let target_rect = if let Some(mon) = target {
            let pos = mon.position();
            let size = mon.size();
            let _ = existing.set_position(PhysicalPosition::new(pos.x, pos.y));
            let _ = existing.set_size(PhysicalSize::new(size.width, size.height));
            Some((pos.x, pos.y, size.width, size.height))
        } else {
            let _ = existing.set_size(PhysicalSize::new(width.max(320), height.max(180)));
            None
        };
        existing
            .show()
            .map_err(|e| format!("Failed to show output window: {}", e))?;
        if fullscreen {
            let _ = existing.set_fullscreen(true);
        }
        // Re-assert always-on-top AFTER fullscreen & show without stealing focus from Screen 1.
        let _ = existing.set_always_on_top(topmost);
        #[cfg(windows)]
        apply_output_topmost_noactivate(&existing, topmost, target_rect);
        return Ok(());
    }

    // Use plain "index.html" (no "?window=output" query string, which breaks embedded
    // asset resolution on Windows Tauri v2 and causes a blank white WebView2 window).
    // Running inside an `async fn` command keeps WebviewWindowBuilder::build() off the
    // main UI thread, preventing the documented Windows WebView2 deadlock.
    let mut builder = WebviewWindowBuilder::new(
        &app,
        "output",
        WebviewUrl::App("index.html".into()),
    )
    .initialization_script("window.__VJEXA_WINDOW__ = 'output';(function(){var css='html,body,#root{background:#000!important}.vj-boot-splash{display:none!important}';var add=function(){var p=document.head||document.documentElement;if(!p)return false;var s=document.createElement('style');s.textContent=css;p.appendChild(s);return true;};if(!add())document.addEventListener('DOMContentLoaded',add,{once:true});})();")
    .title("VJexa Output")
    .background_color(Color(0, 0, 0, 255))
    .decorations(false)
    .always_on_top(topmost)
    .skip_taskbar(true)
    .resizable(true)
    .visible(false);

    let app_handle = app.clone();
    let win = if let Some(mon) = target {
        let pos = mon.position();
        let size = mon.size();
        let scale = mon.scale_factor().max(0.5);
        builder = builder
            .position(pos.x as f64 / scale, pos.y as f64 / scale)
            .inner_size(size.width as f64 / scale, size.height as f64 / scale);

        let win = builder
            .build()
            .map_err(|e| format!("Failed to create output window: {}", e))?;

        let _ = win.set_position(PhysicalPosition::new(pos.x, pos.y));
        let _ = win.set_size(PhysicalSize::new(size.width, size.height));
        win.show()
            .map_err(|e| format!("Failed to show output window: {}", e))?;
        if fullscreen {
            let _ = win.set_fullscreen(true);
        }
        // Re-assert always-on-top AFTER fullscreen & show without stealing focus from Screen 1.
        let _ = win.set_always_on_top(topmost);
        #[cfg(windows)]
        apply_output_topmost_noactivate(&win, topmost, Some((pos.x, pos.y, size.width, size.height)));
        win
    } else {
        let win = builder
            .inner_size(width.max(320) as f64, height.max(180) as f64)
            .build()
            .map_err(|e| format!("Failed to create output window: {}", e))?;
        win.show()
            .map_err(|e| format!("Failed to show output window: {}", e))?;
        if fullscreen {
            let _ = win.set_fullscreen(true);
        }
        let _ = win.set_always_on_top(topmost);
        #[cfg(windows)]
        apply_output_topmost_noactivate(&win, topmost, None);
        win
    };

    #[cfg(desktop)]
    permissions::install_permission_handler(&win, app_handle.clone());

    // Keep main window outputOpen state synced even if closed via Alt+F4 or Task Manager
    win.on_window_event(move |event| {
        if matches!(event, tauri::WindowEvent::Destroyed) {
            let _ = tauri::Emitter::emit(
                &app_handle,
                SCENE_SYNC_EVENT,
                serde_json::json!({ "type": "OUTPUT_CLOSED" }),
            );
        }
    });

    Ok(())
}

#[tauri::command]
fn close_output_window(app: AppHandle) -> Result<(), String> {
    if let Some(win) = app.get_webview_window("output") {
        win.close().map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn normalize_cli_media_arg(file_path: &str) -> String {
    let path = Path::new(file_path);
    if path.is_relative() && file_path.starts_with('-') {
        format!("./{}", file_path)
    } else {
        file_path.to_string()
    }
}

#[tauri::command]
async fn scan_media_folder(
    app: AppHandle,
    folder_path: String,
) -> Result<Vec<NativeMediaEntry>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = Path::new(&folder_path);
        if !root.is_dir() {
            return Err("Selected path is not a directory.".into());
        }

        let mut entries = Vec::new();
        for entry in WalkDir::new(root)
            .follow_links(false)
            .into_iter()
            .filter_map(|e| e.ok())
        {
            if !entry.file_type().is_file() {
                continue;
            }
            let path = entry.path();
            if let Some((media_type, extension)) = classify_extension(path) {
                allow_media_file_in_asset_scope(&app, path);
                let name = path
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .unwrap_or("Untitled")
                    .to_string();
                let folder = path
                    .parent()
                    .and_then(|p| p.file_name())
                    .and_then(|s| s.to_str())
                    .unwrap_or("Imported")
                    .to_string();
                let size_bytes = entry.metadata().map(|m| m.len()).unwrap_or(0);
                entries.push(NativeMediaEntry {
                    path: path.to_string_lossy().to_string(),
                    name,
                    folder,
                    extension,
                    media_type: media_type.to_string(),
                    size_bytes,
                });
                if entries.len() >= MAX_SCAN_ENTRIES {
                    break;
                }
            }
        }

        entries.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
        Ok(entries)
    })
    .await
    .map_err(|e| format!("Folder scan task failed: {}", e))?
}

#[tauri::command]
async fn expand_media_paths(app: AppHandle, paths: Vec<String>) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut results = Vec::new();
        let mut seen = HashSet::new();

        for raw in paths {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                continue;
            }
            let p = Path::new(trimmed);
            if p.is_file() {
                if classify_extension(p).is_some() {
                    let key = if cfg!(windows) {
                        trimmed.replace('/', "\\").to_lowercase()
                    } else {
                        trimmed.to_string()
                    };
                    if seen.insert(key) {
                        allow_media_file_in_asset_scope(&app, p);
                        results.push(trimmed.to_string());
                    }
                }
            } else if p.is_dir() {
                for entry in WalkDir::new(p)
                    .follow_links(false)
                    .into_iter()
                    .filter_map(|e| e.ok())
                {
                    if !entry.file_type().is_file() {
                        continue;
                    }
                    let ep = entry.path();
                    if classify_extension(ep).is_some() {
                        let s = ep.to_string_lossy().to_string();
                        let key = if cfg!(windows) {
                            s.replace('/', "\\").to_lowercase()
                        } else {
                            s.clone()
                        };
                        if seen.insert(key) {
                            allow_media_file_in_asset_scope(&app, ep);
                            results.push(s);
                        }
                    }
                    if results.len() >= MAX_SCAN_ENTRIES {
                        break;
                    }
                }
            }
            if results.len() >= MAX_SCAN_ENTRIES {
                break;
            }
        }

        Ok(results)
    })
    .await
    .map_err(|e| format!("Expand dropped paths failed: {}", e))?
}

#[tauri::command]
async fn probe_media(app: AppHandle, file_path: String) -> Result<NativeProbeResult, String> {
    let tools = discover_runtime_tools_for_app(&app);
    let ffprobe_program = tools
        .ffprobe
        .path
        .ok_or_else(|| "ffprobe is not installed (bundled, auto-installed, or on PATH).".to_string())?;
    let app_for_scope = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let path = Path::new(&file_path);
        if !path.is_file() {
            return Err("Media file does not exist.".into());
        }
        if classify_extension(path).is_none() {
            return Err("Unsupported media file type.".into());
        }
        allow_media_file_in_asset_scope(&app_for_scope, path);
        let safe_arg = normalize_cli_media_arg(&file_path);

        let output = hidden_command(&ffprobe_program)
            .args([
                "-v",
                "error",
                "-show_entries",
                "format=duration:stream=codec_name,codec_type,width,height",
                "-of",
                "json",
                &safe_arg,
            ])
            .output()
            .map_err(|e| format!("ffprobe unavailable: {}", e))?;

        if !output.status.success() {
            return Err("ffprobe failed to inspect media file".into());
        }

        let parsed: serde_json::Value =
            serde_json::from_slice(&output.stdout).map_err(|e| e.to_string())?;

        let mut width = 0u32;
        let mut height = 0u32;
        let mut codec: Option<String> = None;
        let mut has_audio = false;

        if let Some(streams) = parsed.get("streams").and_then(|v| v.as_array()) {
            for s in streams {
                match s.get("codec_type").and_then(|v| v.as_str()) {
                    Some("video") if width == 0 => {
                        width = s
                            .get("width")
                            .and_then(|v| v.as_u64())
                            .and_then(|v| u32::try_from(v).ok())
                            .unwrap_or(0);
                        height = s
                            .get("height")
                            .and_then(|v| v.as_u64())
                            .and_then(|v| u32::try_from(v).ok())
                            .unwrap_or(0);
                        codec = s.get("codec_name").and_then(|v| v.as_str()).map(|x| x.to_string());
                    }
                    Some("audio") => {
                        has_audio = true;
                        if codec.is_none() {
                            codec = s
                                .get("codec_name")
                                .and_then(|v| v.as_str())
                                .map(|x| x.to_string());
                        }
                    }
                    _ => {}
                }
            }
        }

        let duration_sec = parsed
            .get("format")
            .and_then(|f| f.get("duration"))
            .and_then(|d| d.as_str())
            .and_then(|s| s.parse::<f64>().ok())
            .filter(|v| v.is_finite() && *v >= 0.0)
            .unwrap_or(0.0);

        Ok(NativeProbeResult {
            width,
            height,
            duration_sec,
            codec,
            has_audio,
        })
    })
    .await
    .map_err(|e| format!("Media probe task failed: {}", e))?
}

fn run_ffmpeg_thumbnail(ffmpeg_program: &str, safe_file_arg: &str, seek_sec: &str) -> Result<Vec<u8>, String> {
    let output = hidden_command(ffmpeg_program)
        .args([
            "-nostdin",
            "-threads",
            "1",
            "-v",
            "error",
            "-ss",
            seek_sec,
            "-i",
            safe_file_arg,
            "-frames:v",
            "1",
            "-vf",
            "scale=320:180:force_original_aspect_ratio=decrease,pad=320:180:(ow-iw)/2:(oh-ih)/2:black",
            "-f",
            "image2pipe",
            "-vcodec",
            "mjpeg",
            "-",
        ])
        .output()
        .map_err(|e| format!("ffmpeg unavailable: {}", e))?;

    if !output.status.success() || output.stdout.is_empty() {
        return Err("ffmpeg could not extract thumbnail frame".into());
    }
    Ok(output.stdout)
}

#[tauri::command]
async fn generate_thumbnail(app: AppHandle, file_path: String) -> Result<String, String> {
    let tools = discover_runtime_tools_for_app(&app);
    let ffmpeg_program = tools
        .ffmpeg
        .path
        .ok_or_else(|| "ffmpeg is not installed (bundled, auto-installed, or on PATH).".to_string())?;
    let app_for_scope = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let path = Path::new(&file_path);
        if !path.is_file() {
            return Err("Media file does not exist.".into());
        }
        if classify_extension(path).is_none() {
            return Err("Unsupported media file type.".into());
        }
        allow_media_file_in_asset_scope(&app_for_scope, path);
        let safe_arg = normalize_cli_media_arg(&file_path);

        // Try frame at 1s first, then fall back to frame 0s for short clips (< 1s)
        let bytes = run_ffmpeg_thumbnail(&ffmpeg_program, &safe_arg, "1")
            .or_else(|_| run_ffmpeg_thumbnail(&ffmpeg_program, &safe_arg, "0"))?;

        let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
        Ok(format!("data:image/jpeg;base64,{}", b64))
    })
    .await
    .map_err(|e| format!("Thumbnail task failed: {}", e))?
}

#[tauri::command]
fn check_files_exist(app: AppHandle, paths: Vec<String>) -> HashMap<String, bool> {
    paths
        .into_iter()
        .map(|p| {
            let path = Path::new(&p);
            let exists = path.is_file();
            if exists {
                allow_media_file_in_asset_scope(&app, path);
            }
            (p, exists)
        })
        .collect()
}

fn write_temp_file_synced(tmp: &Path, contents: &[u8]) -> Result<(), String> {
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(tmp)
        .map_err(|e| format!("Write failed: {}", e))?;

    let write_res = (|| -> std::io::Result<()> {
        file.write_all(contents)?;
        file.sync_all()?;
        Ok(())
    })();

    drop(file);
    if let Err(e) = write_res {
        let _ = fs::remove_file(tmp);
        return Err(format!("Write failed: {}", e));
    }
    Ok(())
}

#[cfg(not(windows))]
fn sync_parent_dir(target: &Path) {
    if let Some(parent) = target.parent() {
        let dir_path = if parent.as_os_str().is_empty() {
            Path::new(".")
        } else {
            parent
        };
        if let Ok(dir) = fs::File::open(dir_path) {
            let _ = dir.sync_all();
        }
    }
}

#[cfg(windows)]
fn sync_parent_dir(_target: &Path) {
    // Directory fsync is not generally supported via File::open on Windows NTFS;
    // the temporary file itself is flushed via file.sync_all() before rename.
}

/// Replaces `target` with `tmp` using a backup file so existing data is never
/// silently lost if the final rename fails. Separated for deterministic testing
/// across both Linux and Windows.
#[cfg(any(windows, test))]
fn replace_with_backup<F>(
    tmp: &Path,
    target: &Path,
    backup: &Path,
    mut rename_fn: F,
) -> Result<(), String>
where
    F: FnMut(&Path, &Path) -> std::io::Result<()>,
{
    if let Err(bak_err) = rename_fn(target, backup) {
        let _ = fs::remove_file(tmp);
        return Err(format!("Atomic backup failed: {}", bak_err));
    }

    match rename_fn(tmp, target) {
        Ok(()) => {
            let _ = fs::remove_file(backup);
            Ok(())
        }
        Err(retry_err) => {
            let _ = fs::remove_file(tmp);
            match rename_fn(backup, target) {
                Ok(()) => Err(format!(
                    "Atomic rename failed (original file restored): {}",
                    retry_err
                )),
                Err(restore_err) => Err(format!(
                    "Atomic rename failed ({}) and backup restoration failed ({}). Original data is preserved at: {}",
                    retry_err,
                    restore_err,
                    backup.display()
                )),
            }
        }
    }
}

fn save_file_atomic(target: &Path, contents: &str) -> Result<(), String> {
    if target.is_dir() {
        return Err("Atomic rename failed: target path is a directory.".into());
    }

    if let Some(parent) = target.parent() {
        if !parent.as_os_str().is_empty() && !parent.exists() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("Could not create directory: {}", e))?;
        }
    }

    let file_name = target
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("file.json");
    let seq = TEMP_FILE_COUNTER.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id();
    let tmp = target.with_file_name(format!(".{}.{}.{}.tmp", file_name, pid, seq));

    write_temp_file_synced(&tmp, contents.as_bytes())?;

    if let Err(_err) = fs::rename(&tmp, target) {
        // Backup-preserving Windows rename fallback so the original file is never lost on failure
        #[cfg(windows)]
        {
            if target.is_file() {
                let backup = target.with_file_name(format!(".{}.{}.{}.bak", file_name, pid, seq));
                replace_with_backup(&tmp, target, &backup, |from, to| fs::rename(from, to))?;
            } else if target.is_dir() {
                let _ = fs::remove_file(&tmp);
                return Err("Atomic rename failed: target path is a directory.".into());
            } else if let Err(retry_err) = fs::rename(&tmp, target) {
                let _ = fs::remove_file(&tmp);
                return Err(format!("Atomic rename failed: {}", retry_err));
            }
        }
        #[cfg(not(windows))]
        {
            let _ = fs::remove_file(&tmp);
            return Err(format!("Atomic rename failed: {}", _err));
        }
    }

    sync_parent_dir(target);
    Ok(())
}

fn save_project_file_atomic(file_path: &str, contents: &str) -> Result<(), String> {
    if (contents.len() as u64) > MAX_PROJECT_BYTES {
        return Err("Project file exceeds the 50 MB safety limit.".into());
    }
    let target = validate_json_path(file_path)?;
    save_file_atomic(&target, contents)
}

#[tauri::command]
fn save_project_file(file_path: String, contents: String) -> Result<(), String> {
    save_project_file_atomic(&file_path, &contents)
}

#[tauri::command]
fn load_project_file(file_path: String) -> Result<String, String> {
    let path = validate_json_path(&file_path)?;
    if !path.is_file() {
        return Err("Project file does not exist.".into());
    }
    let meta = fs::metadata(&path).map_err(|e| format!("Could not stat project: {}", e))?;
    if meta.len() > MAX_PROJECT_BYTES {
        return Err("Project file exceeds the 50 MB safety limit.".into());
    }
    fs::read_to_string(&path).map_err(|e| format!("Could not read project: {}", e))
}

fn prefs_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_config_dir()
        .map_err(|e| format!("Could not resolve config directory: {}", e))?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("preferences.json"))
}

pub(crate) fn read_preferences_raw(app: &AppHandle) -> Option<String> {
    let path = prefs_path(app).ok()?;
    if !path.is_file() {
        return None;
    }
    let meta = fs::metadata(&path).ok()?;
    if meta.len() > MAX_PREFERENCES_BYTES {
        eprintln!(
            "Preferences file exceeds {} byte safety limit; ignoring.",
            MAX_PREFERENCES_BYTES
        );
        return None;
    }
    fs::read_to_string(path).ok()
}

pub(crate) fn write_preferences_raw(app: &AppHandle, contents: &str) -> Result<(), String> {
    if (contents.len() as u64) > MAX_PREFERENCES_BYTES {
        return Err("Preferences file exceeds the 1 MB safety limit.".into());
    }
    let path = prefs_path(app)?;
    save_file_atomic(&path, contents)
}

#[tauri::command]
fn save_preferences(app: AppHandle, contents: String) -> Result<(), String> {
    write_preferences_raw(&app, &contents)
}

#[tauri::command]
fn load_preferences(app: AppHandle) -> Result<Option<String>, String> {
    let path = prefs_path(&app)?;
    if !path.is_file() {
        return Ok(None);
    }
    let meta = fs::metadata(&path).map_err(|e| format!("Could not stat preferences: {}", e))?;
    if meta.len() > MAX_PREFERENCES_BYTES {
        return Err("Preferences file exceeds the 1 MB safety limit.".into());
    }
    fs::read_to_string(path).map(Some).map_err(|e| e.to_string())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
struct MainWindowState {
    width: u32,
    height: u32,
    x: i32,
    y: i32,
    maximized: bool,
}

impl Default for MainWindowState {
    fn default() -> Self {
        Self {
            width: DEFAULT_MAIN_WINDOW_WIDTH,
            height: DEFAULT_MAIN_WINDOW_HEIGHT,
            x: 0,
            y: 0,
            maximized: true,
        }
    }
}

impl MainWindowState {
    fn clamped(self) -> Self {
        Self {
            width: self
                .width
                .clamp(MIN_MAIN_WINDOW_WIDTH, MAX_MAIN_WINDOW_WIDTH),
            height: self
                .height
                .clamp(MIN_MAIN_WINDOW_HEIGHT, MAX_MAIN_WINDOW_HEIGHT),
            x: self.x,
            y: self.y,
            maximized: self.maximized,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct MonitorRect {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
}

fn parse_window_state_json(raw: &str) -> Option<MainWindowState> {
    if (raw.len() as u64) > MAX_WINDOW_STATE_BYTES {
        return None;
    }
    serde_json::from_str::<MainWindowState>(raw)
        .ok()
        .map(MainWindowState::clamped)
}

fn validate_window_rect_on_monitors(
    state: MainWindowState,
    monitors: &[MonitorRect],
) -> (MainWindowState, bool) {
    let clamped = state.clamped();
    if monitors.is_empty() {
        return (clamped, false);
    }

    let win_left = clamped.x as i64;
    let win_top = clamped.y as i64;
    let win_right = win_left + clamped.width as i64;
    let win_bottom = win_top + clamped.height as i64;

    let visible_on_any = monitors.iter().any(|m| {
        let mon_left = m.x as i64;
        let mon_top = m.y as i64;
        let mon_right = mon_left + m.width as i64;
        let mon_bottom = mon_top + m.height as i64;
        let overlap_w = win_right.min(mon_right) - win_left.max(mon_left);
        let overlap_h = win_bottom.min(mon_bottom) - win_top.max(mon_top);
        let top_reachable = win_top >= mon_top - 40 && win_top <= mon_bottom - 40;
        overlap_w >= 200 && overlap_h >= 100 && top_reachable
    });

    if visible_on_any {
        return (clamped, true);
    }

    // Off-screen or unplugged monitor: center safely on the primary/first monitor.
    let primary = monitors[0];
    let safe_w = clamped
        .width
        .min(primary.width.max(MIN_MAIN_WINDOW_WIDTH))
        .clamp(MIN_MAIN_WINDOW_WIDTH, MAX_MAIN_WINDOW_WIDTH);
    let safe_h = clamped
        .height
        .min(primary.height.max(MIN_MAIN_WINDOW_HEIGHT))
        .clamp(MIN_MAIN_WINDOW_HEIGHT, MAX_MAIN_WINDOW_HEIGHT);
    let centered_x = primary.x as i64 + (primary.width as i64 - safe_w as i64) / 2;
    let centered_y = primary.y as i64 + (primary.height as i64 - safe_h as i64) / 2;
    let reset = MainWindowState {
        width: safe_w,
        height: safe_h,
        x: centered_x.clamp(i32::MIN as i64, i32::MAX as i64) as i32,
        y: centered_y.clamp(i32::MIN as i64, i32::MAX as i64) as i32,
        maximized: clamped.maximized,
    };
    (reset, true)
}

fn apply_window_state_update(
    prev: MainWindowState,
    is_minimized: bool,
    is_maximized: bool,
    outer_pos: Option<(i32, i32)>,
    inner_size: Option<(u32, u32)>,
) -> Option<MainWindowState> {
    if is_minimized {
        return None;
    }
    if is_maximized {
        if prev.maximized {
            return None;
        }
        return Some(MainWindowState {
            maximized: true,
            ..prev
        });
    }
    let mut next = prev;
    next.maximized = false;
    if let Some((w, h)) = inner_size {
        if w > 0 && h > 0 {
            next.width = w.clamp(MIN_MAIN_WINDOW_WIDTH, MAX_MAIN_WINDOW_WIDTH);
            next.height = h.clamp(MIN_MAIN_WINDOW_HEIGHT, MAX_MAIN_WINDOW_HEIGHT);
        }
    }
    if let Some((x, y)) = outer_pos {
        next.x = x;
        next.y = y;
    }
    if next == prev {
        return None;
    }
    Some(next)
}

#[cfg(desktop)]
struct MainWindowStateTracker {
    path: PathBuf,
    state: std::sync::Mutex<MainWindowState>,
    write_gen: AtomicU64,
}

#[cfg(desktop)]
impl MainWindowStateTracker {
    fn new(path: PathBuf, initial: MainWindowState) -> Self {
        Self {
            path,
            state: std::sync::Mutex::new(initial),
            write_gen: AtomicU64::new(0),
        }
    }

    fn update_from_window(&self, win: &tauri::WebviewWindow) -> Option<MainWindowState> {
        let is_minimized = win.is_minimized().unwrap_or(false);
        let is_maximized = win.is_maximized().unwrap_or(false);
        let outer_pos = win.outer_position().ok().map(|p| (p.x, p.y));
        let inner_size = win.inner_size().ok().map(|s| (s.width, s.height));
        let mut guard = self.state.lock().ok()?;
        let next = apply_window_state_update(*guard, is_minimized, is_maximized, outer_pos, inner_size)?;
        *guard = next;
        Some(next)
    }

    fn schedule_save(self: &std::sync::Arc<Self>) {
        let gen = self.write_gen.fetch_add(1, Ordering::SeqCst) + 1;
        let tracker = std::sync::Arc::clone(self);
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(WINDOW_STATE_DEBOUNCE_MS));
            if tracker.write_gen.load(Ordering::SeqCst) != gen {
                return;
            }
            tracker.flush_now();
        });
    }

    fn flush_now(&self) {
        let snapshot = match self.state.lock() {
            Ok(guard) => *guard,
            Err(_) => return,
        };
        if let Ok(json) = serde_json::to_string_pretty(&snapshot) {
            if let Err(err) = save_file_atomic(&self.path, &json) {
                eprintln!("Could not persist main window state: {}", err);
            }
        }
    }
}

#[cfg(desktop)]
fn window_state_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_config_dir()
        .map_err(|e| format!("Could not resolve config directory: {}", e))?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join(WINDOW_STATE_FILE))
}

#[cfg(desktop)]
fn read_window_state_file(path: &Path) -> Option<MainWindowState> {
    if !path.is_file() {
        return None;
    }
    let meta = fs::metadata(path).ok()?;
    if meta.len() > MAX_WINDOW_STATE_BYTES {
        eprintln!(
            "Window state file exceeds {} byte safety limit; ignoring.",
            MAX_WINDOW_STATE_BYTES
        );
        return None;
    }
    let raw = fs::read_to_string(path).ok()?;
    parse_window_state_json(&raw)
}

fn last_session_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_config_dir()
        .map_err(|e| format!("Could not resolve config directory: {}", e))?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join(LAST_SESSION_FILE))
}

#[tauri::command]
fn save_last_session(app: AppHandle, contents: String) -> Result<(), String> {
    if (contents.len() as u64) > MAX_PROJECT_BYTES {
        return Err("Session file exceeds the 50 MB safety limit.".into());
    }
    let path = last_session_path(&app)?;
    save_file_atomic(&path, &contents)
}

#[tauri::command]
fn load_last_session(app: AppHandle) -> Result<Option<String>, String> {
    let path = last_session_path(&app)?;
    if !path.is_file() {
        return Ok(None);
    }
    let meta = fs::metadata(&path).map_err(|e| format!("Could not stat last session: {}", e))?;
    if meta.len() > MAX_PROJECT_BYTES {
        return Err("Last session file exceeds the 50 MB safety limit.".into());
    }
    fs::read_to_string(path).map(Some).map_err(|e| e.to_string())
}

#[tauri::command]
fn sync_engine_snapshot(
    app: AppHandle,
    state: tauri::State<'_, PlaybackState>,
    native: tauri::State<'_, NativeEngineManager>,
    snapshot: EngineSnapshot,
) -> Result<(), String> {
    let sanitized = snapshot.sanitized();
    native.sync_snapshot_state(&sanitized);
    {
        let mut guard = state.0.lock().map_err(|_| "State lock poisoned")?;
        *guard = sanitized.clone();
    }
    let _ = app.emit(SCENE_SYNC_EVENT, sanitized);
    Ok(())
}

#[tauri::command]
async fn get_native_engine_status(
    state: tauri::State<'_, NativeEngineManager>,
    refresh_probe: Option<bool>,
) -> Result<NativeEngineStatus, String> {
    if refresh_probe.unwrap_or(false) {
        let managed = state.app_managed_dir();
        let probe = tauri::async_runtime::spawn_blocking(move || {
            native_engine::decoder::probe_ffmpeg_hwaccels_with_dir(managed.as_deref())
        })
        .await
        .map_err(|e| format!("Native engine probe task failed: {}", e))?;
        state.set_ffmpeg_probe(probe)?;
    }
    state.status(false)
}

#[tauri::command]
fn set_preferred_media_backend(
    state: tauri::State<'_, NativeEngineManager>,
    backend: EngineBackend,
) -> Result<NativeEngineStatus, String> {
    state.set_preferred_backend(backend)
}

#[tauri::command]
fn set_native_compute_mode(
    state: tauri::State<'_, NativeEngineManager>,
    mode: native_engine::ComputeMode,
) -> Result<native_engine::NativeEngineConfig, String> {
    state.set_compute_mode(mode)
}

#[tauri::command]
fn native_engine_open(
    state: tauri::State<'_, NativeEngineManager>,
    path: String,
    prefer_hw: Option<bool>,
    autoplay: Option<bool>,
    loop_enabled: Option<bool>,
    start_ms: Option<u64>,
) -> Result<DecoderStatus, String> {
    state.open_media(
        path,
        prefer_hw,
        autoplay.unwrap_or(false),
        loop_enabled.unwrap_or(false),
        start_ms.unwrap_or(0),
    )
}

#[tauri::command]
fn native_engine_control(
    state: tauri::State<'_, NativeEngineManager>,
    command: DecoderCommand,
) -> Result<DecoderStatus, String> {
    state.control_playback(command)
}

#[tauri::command]
fn native_engine_decoder_status(
    state: tauri::State<'_, NativeEngineManager>,
) -> Result<DecoderStatus, String> {
    state.decoder_status()
}

#[tauri::command]
fn native_engine_runtime_info(
    state: tauri::State<'_, NativeEngineManager>,
) -> native_engine::runtime::RuntimeToolPaths {
    state.runtime_tools()
}

#[tauri::command]
fn native_engine_sync_layers(
    state: tauri::State<'_, NativeEngineManager>,
    snapshot: EngineSnapshot,
) -> Result<native_engine::layer_pool::MultiLayerPoolStatus, String> {
    let sanitized = snapshot.sanitized();
    state.sync_multi_layer_snapshot(&sanitized)
}

#[tauri::command]
fn native_engine_multi_layer_status(
    state: tauri::State<'_, NativeEngineManager>,
) -> Result<native_engine::layer_pool::MultiLayerPoolStatus, String> {
    state.multi_layer_status()
}

#[tauri::command]
fn native_engine_stop_layers(state: tauri::State<'_, NativeEngineManager>) -> Result<(), String> {
    state.stop_multi_layer_pool()
}

#[tauri::command]
fn native_renderer_sync_visualizers(
    state: tauri::State<'_, NativeEngineManager>,
    layers: Vec<native_engine::d3d11_backend::NativeVisualizerLayerState>,
) -> Result<bool, String> {
    state.sync_native_visualizers(layers)
}

#[tauri::command]
fn native_renderer_sync_text_layers(
    state: tauri::State<'_, NativeEngineManager>,
    layers: Vec<native_engine::text_overlay_dwrite::NativeTextOverlayLayer>,
) -> Result<bool, String> {
    state.sync_native_text_layers(layers)
}

#[tauri::command]
fn native_renderer_open_output(
    app: AppHandle,
    state: tauri::State<'_, NativeEngineManager>,
    monitor_id: String,
    width: Option<u32>,
    height: Option<u32>,
    fullscreen: Option<bool>,
    always_on_top: Option<bool>,
) -> Result<native_engine::d3d11_backend::NativeRendererStatus, String> {
    let _ = fullscreen;
    let monitors = app
        .available_monitors()
        .map_err(|e| format!("Could not read monitors: {}", e))?;
    let selected_idx = monitor_id
        .strip_prefix("monitor_")
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(0);
    let primary_idx = find_primary_monitor_index(&app, &monitors);
    let target = resolve_target_monitor_index(monitors.len(), selected_idx, primary_idx)
        .and_then(|i| monitors.get(i));
    let (x, y, w, h) = if let Some(mon) = target {
        let pos = mon.position();
        let size = mon.size();
        (pos.x, pos.y, size.width.max(320), size.height.max(180))
    } else {
        (0, 0, width.unwrap_or(1920).max(320), height.unwrap_or(1080).max(180))
    };
    state.open_native_output(x, y, w, h, always_on_top.unwrap_or(true))
}

#[tauri::command]
fn native_renderer_close_output(
    state: tauri::State<'_, NativeEngineManager>,
) -> Result<native_engine::d3d11_backend::NativeRendererStatus, String> {
    state.close_native_output()
}

#[tauri::command]
fn native_renderer_status(
    state: tauri::State<'_, NativeEngineManager>,
) -> Result<native_engine::d3d11_backend::NativeRendererStatus, String> {
    state.native_renderer_status()
}

#[tauri::command]
fn native_renderer_set_blackout(
    state: tauri::State<'_, NativeEngineManager>,
    enabled: bool,
) -> Result<(), String> {
    state.set_native_blackout(enabled)
}

#[tauri::command]
fn native_renderer_set_flash(
    state: tauri::State<'_, NativeEngineManager>,
    enabled: bool,
) -> Result<(), String> {
    state.set_native_flash(enabled)
}

#[tauri::command]
fn native_renderer_set_fit(
    state: tauri::State<'_, NativeEngineManager>,
    cover: bool,
) -> Result<(), String> {
    state.set_native_fit_cover(cover)
}

#[tauri::command]
fn set_output_always_on_top(
    app: AppHandle,
    state: tauri::State<'_, NativeEngineManager>,
    always_on_top: bool,
) -> Result<(), String> {
    if let Some(win) = app.get_webview_window("output") {
        win.set_always_on_top(always_on_top)
            .map_err(|e| format!("Failed to update output topmost state: {}", e))?;
        #[cfg(windows)]
        apply_output_topmost_noactivate(&win, always_on_top, None);
    }
    state.set_native_always_on_top(always_on_top)?;
    Ok(())
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
fn native_renderer_set_effects(
    state: tauri::State<'_, NativeEngineManager>,
    opacity: f32,
    brightness: f32,
    contrast: f32,
    saturation: f32,
    invert: bool,
    mirror_x: bool,
    blend_mode: String,
    hue_shift_rad: Option<f32>,
    vignette: Option<f32>,
    rgb_split: Option<f32>,
    offset_x: Option<f32>,
    offset_y: Option<f32>,
    scale_x: Option<f32>,
    scale_y: Option<f32>,
    rotation_rad: Option<f32>,
    blur_px: Option<f32>,
    wipe_x: Option<f32>,
) -> Result<(), String> {
    state.set_native_effects(
        opacity,
        brightness,
        contrast,
        saturation,
        invert,
        mirror_x,
        &blend_mode,
        hue_shift_rad,
        vignette,
        rgb_split,
        offset_x,
        offset_y,
        scale_x,
        scale_y,
        rotation_rad,
        blur_px,
        wipe_x,
    )
}

#[tauri::command]
fn native_renderer_set_output_mapping(
    state: tauri::State<'_, NativeEngineManager>,
    mapping: native_engine::output_mapping::OutputMappingConfig,
) -> Result<(), String> {
    state.set_native_output_mapping(mapping)
}

#[tauri::command]
fn native_renderer_sync_clock(
    state: tauri::State<'_, NativeEngineManager>,
    position_ms: u64,
    playing: bool,
    speed: f64,
) -> Result<(), String> {
    state.sync_native_target_clock(position_ms, playing, speed)
}

#[tauri::command]
fn native_renderer_set_preview_mirror(
    state: tauri::State<'_, NativeEngineManager>,
    enabled: bool,
    max_width: Option<u32>,
    max_height: Option<u32>,
    max_fps: Option<u32>,
) -> Result<(), String> {
    state.set_preview_mirror(native_engine::d3d11_backend::PreviewMirrorConfig {
        enabled,
        max_width: max_width.unwrap_or(0),
        max_height: max_height.unwrap_or(0),
        max_fps: max_fps.unwrap_or(0),
    })
}

#[tauri::command]
fn native_renderer_get_preview_frame(
    state: tauri::State<'_, NativeEngineManager>,
    since_seq: Option<u64>,
) -> Option<native_engine::d3d11_backend::PreviewMirrorFrame> {
    state.latest_preview_frame(since_seq.unwrap_or(0))
}

#[tauri::command]
fn native_renderer_ensure_engine(
    state: tauri::State<'_, NativeEngineManager>,
) -> Result<native_engine::d3d11_backend::NativeRendererStatus, String> {
    state.ensure_native_engine()
}

#[tauri::command]
fn native_renderer_attach_preview_surface(
    app: AppHandle,
    state: tauri::State<'_, NativeEngineManager>,
    rect: native_engine::d3d11_backend::PreviewSurfaceRect,
) -> Result<bool, String> {
    // Do NOT attach a cross-thread WS_CHILD HWND to Tauri's main WebView2 window from the
    // background D3D11 presenter thread: Win32 implicitly attaches thread input queues and
    // deadlocks synchronously, causing "(Not Responding)". Returning Ok(false) keeps Preview
    // on the always-on offscreen D3D11 Preview Mirror with full 1:1 HLSL FX parity and zero
    // overlay airspace occlusion.
    let _ = (app, state, rect);
    Ok(false)
}

#[tauri::command]
fn native_renderer_update_preview_surface(
    state: tauri::State<'_, NativeEngineManager>,
    rect: native_engine::d3d11_backend::PreviewSurfaceRect,
) -> Result<(), String> {
    state.update_preview_surface_rect(rect)
}

#[tauri::command]
fn native_renderer_detach_preview_surface(
    state: tauri::State<'_, NativeEngineManager>,
) -> Result<(), String> {
    state.detach_preview_surface()
}

#[tauri::command]
fn get_external_video_io_status(
    state: tauri::State<'_, NativeEngineManager>,
) -> Result<native_engine::video_io::ExternalVideoIoStatus, String> {
    state.external_video_io_status()
}

#[tauri::command]
fn set_external_video_io_config(
    state: tauri::State<'_, NativeEngineManager>,
    config: native_engine::video_io::ExternalVideoIoConfig,
) -> Result<native_engine::video_io::ExternalVideoIoStatus, String> {
    state.set_external_video_io_config(config)
}

#[tauri::command]
fn native_audio_status(
    state: tauri::State<'_, NativeEngineManager>,
) -> Result<native_engine::native_audio_backend::NativeAudioStatus, String> {
    state.native_audio_status()
}

#[tauri::command]
fn native_audio_open(
    state: tauri::State<'_, NativeEngineManager>,
    path: String,
    autoplay: bool,
    loop_enabled: bool,
    start_ms: u64,
) -> Result<native_engine::native_audio_backend::NativeAudioStatus, String> {
    state.native_audio_open(&path, autoplay, loop_enabled, start_ms)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
fn native_audio_control(
    state: tauri::State<'_, NativeEngineManager>,
    playing: Option<bool>,
    loop_enabled: Option<bool>,
    seek_ms: Option<u64>,
    layer_volume: Option<f32>,
    layer_mute: Option<bool>,
    master_volume: Option<f32>,
    master_mute: Option<bool>,
    blackout: Option<bool>,
    playback_speed: Option<f32>,
) -> Result<native_engine::native_audio_backend::NativeAudioStatus, String> {
    state.native_audio_control(
        playing,
        loop_enabled,
        seek_ms,
        layer_volume,
        layer_mute,
        master_volume,
        master_mute,
        blackout,
        playback_speed,
    )
}

#[tauri::command]
fn native_audio_stop(
    state: tauri::State<'_, NativeEngineManager>,
) -> Result<native_engine::native_audio_backend::NativeAudioStatus, String> {
    state.native_audio_stop()
}

#[tauri::command]
fn native_audio_visualizer_frame(
    state: tauri::State<'_, NativeEngineManager>,
) -> Result<native_engine::visualizer_native::VisualizerSyncFrame, String> {
    state.native_audio_visualizer_frame()
}

#[tauri::command]
fn get_d3d11va_pool_status(
    state: tauri::State<'_, NativeEngineManager>,
) -> Result<native_engine::d3d11va_decoder::D3d11vaPoolStatus, String> {
    state.d3d11va_pool_status()
}

#[tauri::command]
fn native_renderer_set_loop_mode(
    state: tauri::State<'_, NativeEngineManager>,
    mode: native_engine::d3d11va_decoder::LoopMode,
) -> Result<(), String> {
    state.set_native_loop_mode(mode)
}

#[tauri::command]
fn get_native_text_status(
    state: tauri::State<'_, NativeEngineManager>,
) -> native_engine::text_overlay_dwrite::TextRasterizerStatus {
    state.text_rasterizer_status()
}

#[tauri::command]
fn start_remote_server(
    app: AppHandle,
    state: tauri::State<'_, remote_server::RemoteServerState>,
    port: Option<u16>,
) -> Result<remote_server::RemoteServerStatus, String> {
    state.start(app, port)
}

#[tauri::command]
fn stop_remote_server(
    state: tauri::State<'_, remote_server::RemoteServerState>,
) -> remote_server::RemoteServerStatus {
    state.stop()
}

#[tauri::command]
fn get_remote_server_status(
    state: tauri::State<'_, remote_server::RemoteServerState>,
) -> remote_server::RemoteServerStatus {
    state.status()
}

#[tauri::command]
fn refresh_remote_host_ips(
    state: tauri::State<'_, remote_server::RemoteServerState>,
) -> remote_server::RemoteServerStatus {
    state.refresh_host_ips()
}

#[tauri::command]
async fn check_remote_firewall_status(
    port: Option<u16>,
) -> Result<remote_server::RemoteFirewallStatus, String> {
    tauri::async_runtime::spawn_blocking(move || remote_server::check_remote_firewall_status(port))
        .await
        .map_err(|err| format!("Firewall check task failed: {err}"))
}

#[tauri::command]
async fn allow_remote_firewall_port(
    port: Option<u16>,
) -> Result<remote_server::RemoteFirewallStatus, String> {
    tauri::async_runtime::spawn_blocking(move || remote_server::allow_remote_firewall_port(port))
        .await
        .map_err(|err| format!("Firewall update task failed: {err}"))?
}

#[tauri::command]
fn broadcast_remote_state(
    state: tauri::State<'_, remote_server::RemoteServerState>,
    payload_json: String,
) {
    state.broadcast_text(&payload_json, true);
}

#[tauri::command]
fn broadcast_remote_preview(
    state: tauri::State<'_, remote_server::RemoteServerState>,
    payload_json: String,
) {
    state.broadcast_text(&payload_json, false);
}

#[derive(Debug, Clone, Serialize)]
struct SystemLocalTimeInfo {
    offset_minutes: i32,
    local_hour: u16,
    local_minute: u16,
    local_second: u16,
    local_year: u16,
    local_month: u16,
    local_day: u16,
}

#[cfg(target_os = "windows")]
#[repr(C)]
struct WinSystemTime {
    w_year: u16,
    w_month: u16,
    w_day_of_week: u16,
    w_day: u16,
    w_hour: u16,
    w_minute: u16,
    w_second: u16,
    w_milliseconds: u16,
}

#[cfg(target_os = "windows")]
#[link(name = "kernel32")]
extern "system" {
    fn GetLocalTime(lp_system_time: *mut WinSystemTime);
}

/// Howard Hinnant civil-to-days conversion (days since 1970-01-01).
#[cfg(target_os = "windows")]
fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let m = month as i64;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + day as i64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

#[tauri::command]
fn get_system_local_time_offset_minutes() -> Result<SystemLocalTimeInfo, String> {
    #[cfg(target_os = "windows")]
    {
        let mut st = WinSystemTime {
            w_year: 0,
            w_month: 0,
            w_day_of_week: 0,
            w_day: 0,
            w_hour: 0,
            w_minute: 0,
            w_second: 0,
            w_milliseconds: 0,
        };
        unsafe {
            GetLocalTime(&mut st);
        }
        let local_as_utc_ms = days_from_civil(st.w_year as i64, st.w_month as u32, st.w_day as u32)
            * 86_400_000i64
            + st.w_hour as i64 * 3_600_000i64
            + st.w_minute as i64 * 60_000i64
            + st.w_second as i64 * 1_000i64
            + st.w_milliseconds as i64;
        let utc_now_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|e| format!("System clock error: {e}"))?
            .as_millis() as i64;
        let diff_ms = local_as_utc_ms - utc_now_ms;
        let offset_minutes = ((diff_ms as f64) / 60_000.0).round() as i32;
        Ok(SystemLocalTimeInfo {
            offset_minutes,
            local_hour: st.w_hour,
            local_minute: st.w_minute,
            local_second: st.w_second,
            local_year: st.w_year,
            local_month: st.w_month,
            local_day: st.w_day,
        })
    }
    #[cfg(not(target_os = "windows"))]
    {
        Err("System local time query is only available on Windows".to_string())
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        .manage(PlaybackState::new())
        .manage(NativeEngineManager::from_env())
        .manage(permissions::MediaPermissionState::new())
        .manage(remote_server::RemoteServerState::new())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_process::init());

    #[cfg(desktop)]
    let builder = builder.setup(|app| {
        if let Some(raw_prefs) = read_preferences_raw(app.handle()) {
            let perm_state = app.state::<permissions::MediaPermissionState>();
            perm_state.load_from_prefs_json(&raw_prefs);
        }
        if let Some(main_win) = app.get_webview_window("main") {
            permissions::install_permission_handler(&main_win, app.handle().clone());

            if let Ok(state_path) = window_state_path(app.handle()) {
                let saved = read_window_state_file(&state_path);
                let initial_state = if let Some(raw_state) = saved {
                    let monitors: Vec<MonitorRect> = main_win
                        .available_monitors()
                        .unwrap_or_default()
                        .into_iter()
                        .map(|m| {
                            let pos = m.position();
                            let sz = m.size();
                            MonitorRect {
                                x: pos.x,
                                y: pos.y,
                                width: sz.width,
                                height: sz.height,
                            }
                        })
                        .collect();
                    let (validated, has_position) =
                        validate_window_rect_on_monitors(raw_state, &monitors);
                    let _ = main_win.set_size(PhysicalSize::new(validated.width, validated.height));
                    if has_position {
                        let _ = main_win.set_position(PhysicalPosition::new(validated.x, validated.y));
                    } else {
                        let _ = main_win.center();
                    }
                    if validated.maximized {
                        let _ = main_win.maximize();
                    } else {
                        let _ = main_win.unmaximize();
                    }
                    validated
                } else {
                    MainWindowState::default()
                };

                let tracker = std::sync::Arc::new(MainWindowStateTracker::new(
                    state_path,
                    initial_state,
                ));
                let win_for_events = main_win.clone();
                let tracker_for_events = std::sync::Arc::clone(&tracker);
                main_win.on_window_event(move |event| {
                    if win_for_events.label() != "main" {
                        return;
                    }
                    match event {
                        tauri::WindowEvent::Resized(_) | tauri::WindowEvent::Moved(_) => {
                            if tracker_for_events.update_from_window(&win_for_events).is_some() {
                                tracker_for_events.schedule_save();
                            }
                        }
                        tauri::WindowEvent::CloseRequested { .. } => {
                            let _ = tracker_for_events.update_from_window(&win_for_events);
                            tracker_for_events
                                .write_gen
                                .fetch_add(1, Ordering::SeqCst);
                            tracker_for_events.flush_now();
                        }
                        _ => {}
                    }
                });
            }
        }
        let native = app.state::<NativeEngineManager>();
        if let Some(managed_dir) = resolve_app_managed_ffmpeg_dir(app.handle()) {
            native.set_app_managed_dir(managed_dir);
        }
        let app_handle = app.handle().clone();
        native.set_on_output_closed(std::sync::Arc::new(move || {
            let _ = app_handle.emit(
                SCENE_SYNC_EVENT,
                serde_json::json!({ "type": "OUTPUT_CLOSED" }),
            );
        }));
        let (configured, _, _) = read_updater_config(app.handle());
        if configured {
            app.handle()
                .plugin(tauri_plugin_updater::Builder::new().build())?;
        }
        Ok(())
    });

    builder
        .invoke_handler(tauri::generate_handler![
            check_engine_capabilities,
            install_ffmpeg_runtime,
            get_updater_status,
            list_monitors,
            open_output_window,
            close_output_window,
            scan_media_folder,
            expand_media_paths,
            probe_media,
            generate_thumbnail,
            check_files_exist,
            save_project_file,
            load_project_file,
            save_preferences,
            load_preferences,
            save_last_session,
            load_last_session,
            permissions::set_media_permission_policy,
            permissions::resolve_media_permission_request,
            sync_engine_snapshot,
            get_native_engine_status,
            set_preferred_media_backend,
            set_native_compute_mode,
            native_engine_open,
            native_engine_control,
            native_engine_decoder_status,
            native_engine_runtime_info,
            native_engine_sync_layers,
            native_engine_multi_layer_status,
            native_engine_stop_layers,
            native_renderer_sync_visualizers,
            native_renderer_sync_text_layers,
            native_renderer_open_output,
            native_renderer_close_output,
            native_renderer_status,
            native_renderer_set_blackout,
            native_renderer_set_flash,
            native_renderer_set_fit,
            set_output_always_on_top,
            native_renderer_set_effects,
            native_renderer_set_output_mapping,
            native_renderer_sync_clock,
            native_renderer_set_preview_mirror,
            native_renderer_get_preview_frame,
            native_renderer_ensure_engine,
            native_renderer_attach_preview_surface,
            native_renderer_update_preview_surface,
            native_renderer_detach_preview_surface,
            get_external_video_io_status,
            set_external_video_io_config,
            native_audio_status,
            native_audio_open,
            native_audio_control,
            native_audio_stop,
            native_audio_visualizer_frame,
            native_renderer_set_loop_mode,
            get_d3d11va_pool_status,
            get_native_text_status,
            start_remote_server,
            stop_remote_server,
            get_remote_server_status,
            refresh_remote_host_ips,
            check_remote_firewall_status,
            allow_remote_firewall_port,
            broadcast_remote_state,
            broadcast_remote_preview,
            get_system_local_time_offset_minutes,
        ])
        .run(tauri::generate_context!())
        .expect("error while running VJexa desktop application");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classify_extension_recognizes_media_types() {
        assert_eq!(
            classify_extension(Path::new("loop.MP4")),
            Some(("video", ".mp4".to_string()))
        );
        assert_eq!(
            classify_extension(Path::new("clip.m4v")),
            Some(("video", ".m4v".to_string()))
        );
        assert_eq!(
            classify_extension(Path::new("still.PNG")),
            Some(("image", ".png".to_string()))
        );
        for (file, expected_ext) in [
            ("track.MP3", ".mp3"),
            ("beat.wav", ".wav"),
            ("master.FLAC", ".flac"),
            ("loop.ogg", ".ogg"),
            ("song.m4a", ".m4a"),
            ("fx.aac", ".aac"),
        ] {
            assert_eq!(
                classify_extension(Path::new(file)),
                Some(("audio", expected_ext.to_string()))
            );
        }
        assert_eq!(classify_extension(Path::new("notes.txt")), None);
        assert_eq!(classify_extension(Path::new("noext")), None);
    }

    #[test]
    fn validate_json_path_rejects_invalid_targets() {
        assert!(validate_json_path("").is_err());
        assert!(validate_json_path("   ").is_err());
        assert!(validate_json_path("show.exe").is_err());
        assert!(validate_json_path("C:\\shows\\live.JSON").is_ok());
    }

    fn unique_test_dir(label: &str) -> PathBuf {
        let seq = TEMP_FILE_COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "vjexa_test_{}_{}_{}",
            label,
            std::process::id(),
            seq
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("failed to create test dir");
        dir
    }

    fn count_tmp_files(dir: &Path) -> usize {
        fs::read_dir(dir)
            .map(|entries| {
                entries
                    .filter_map(|e| e.ok())
                    .filter(|e| {
                        e.file_name()
                            .to_str()
                            .map(|n| n.ends_with(".tmp"))
                            .unwrap_or(false)
                    })
                    .count()
            })
            .unwrap_or(0)
    }

    #[test]
    fn save_project_file_atomic_creates_and_overwrites() {
        let dir = unique_test_dir("atomic_create");
        let file = dir.join("nested").join("show.json");
        let path_str = file.to_string_lossy().to_string();

        save_project_file_atomic(&path_str, "{\"version\":2}").expect("initial save failed");
        assert_eq!(fs::read_to_string(&file).unwrap(), "{\"version\":2}");

        save_project_file_atomic(&path_str, "{\"version\":2,\"updated\":true}")
            .expect("overwrite failed");
        assert_eq!(
            fs::read_to_string(&file).unwrap(),
            "{\"version\":2,\"updated\":true}"
        );
        assert_eq!(count_tmp_files(file.parent().unwrap()), 0);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn save_file_atomic_cleans_temp_file_on_rename_failure_and_preserves_dir() {
        let dir = unique_test_dir("atomic_dir_target");
        // Using a directory path as target forces fs::rename(file, dir) to fail on Windows & Unix
        let target_dir = dir.join("locked.json");
        fs::create_dir_all(&target_dir).unwrap();

        let err = save_file_atomic(&target_dir, "{\"new\":true}").unwrap_err();
        assert!(
            err.contains("Atomic rename failed") || err.contains("Atomic backup failed"),
            "unexpected error: {}",
            err
        );
        assert_eq!(count_tmp_files(&dir), 0);
        assert!(target_dir.is_dir());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn write_temp_file_synced_removes_temp_on_create_new_collision() {
        let dir = unique_test_dir("atomic_write_fail");
        let existing_dir_as_tmp = dir.join("collision.tmp");
        fs::create_dir_all(&existing_dir_as_tmp).unwrap();

        let err = write_temp_file_synced(&existing_dir_as_tmp, b"data").unwrap_err();
        assert!(err.contains("Write failed"), "unexpected error: {}", err);

        let missing_parent_tmp = dir.join("no_such_dir").join("file.tmp");
        let err2 = write_temp_file_synced(&missing_parent_tmp, b"data").unwrap_err();
        assert!(err2.contains("Write failed"), "unexpected error: {}", err2);
        assert!(!missing_parent_tmp.exists());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn replace_with_backup_swaps_and_cleans_backup_on_success() {
        let dir = unique_test_dir("bak_ok");
        let target = dir.join("show.json");
        let tmp = dir.join(".show.json.tmp");
        let backup = dir.join(".show.json.bak");
        fs::write(&target, "old").unwrap();
        fs::write(&tmp, "new").unwrap();

        replace_with_backup(&tmp, &target, &backup, |from, to| fs::rename(from, to))
            .expect("swap should succeed");
        assert_eq!(fs::read_to_string(&target).unwrap(), "new");
        assert!(!tmp.exists());
        assert!(!backup.exists());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn replace_with_backup_cleans_tmp_when_backup_rename_fails() {
        let dir = unique_test_dir("bak_fail");
        let target = dir.join("show.json");
        let tmp = dir.join(".show.json.tmp");
        let backup = dir.join(".show.json.bak");
        fs::write(&target, "original").unwrap();
        fs::write(&tmp, "new").unwrap();

        let err = replace_with_backup(&tmp, &target, &backup, |_from, _to| {
            Err(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "file locked",
            ))
        })
        .unwrap_err();

        assert!(err.contains("Atomic backup failed"));
        assert_eq!(fs::read_to_string(&target).unwrap(), "original");
        assert!(!tmp.exists());
        assert!(!backup.exists());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn replace_with_backup_restores_original_when_replacement_fails() {
        let dir = unique_test_dir("bak_restore");
        let target = dir.join("show.json");
        let tmp = dir.join(".show.json.tmp");
        let backup = dir.join(".show.json.bak");
        fs::write(&target, "original").unwrap();
        fs::write(&tmp, "new").unwrap();

        let mut call = 0usize;
        let err = replace_with_backup(&tmp, &target, &backup, |from, to| {
            call += 1;
            if call == 2 {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "simulated replace failure",
                ));
            }
            fs::rename(from, to)
        })
        .unwrap_err();

        assert!(err.contains("original file restored"), "unexpected: {}", err);
        assert_eq!(fs::read_to_string(&target).unwrap(), "original");
        assert!(!tmp.exists());
        assert!(!backup.exists());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn replace_with_backup_reports_backup_path_when_restore_fails() {
        let dir = unique_test_dir("bak_restore_fail");
        let target = dir.join("show.json");
        let tmp = dir.join(".show.json.tmp");
        let backup = dir.join(".show.json.bak");
        fs::write(&target, "original").unwrap();
        fs::write(&tmp, "new").unwrap();

        let mut call = 0usize;
        let err = replace_with_backup(&tmp, &target, &backup, |from, to| {
            call += 1;
            if call == 1 {
                return fs::rename(from, to);
            }
            Err(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "simulated locked target",
            ))
        })
        .unwrap_err();

        let backup_str = backup.display().to_string();
        assert!(
            err.contains(&backup_str),
            "error must report backup path '{}', got: {}",
            backup_str,
            err
        );
        assert!(!tmp.exists());
        assert!(backup.exists());
        assert_eq!(fs::read_to_string(&backup).unwrap(), "original");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn allowed_updater_url_enforces_https_and_github_hosts() {
        assert!(is_allowed_https_updater_url(
            "https://github.com/hamzakarkich/VJexa/releases/latest/download/latest.json"
        ));
        assert!(is_allowed_https_updater_url(
            "https://raw.githubusercontent.com/hamzakarkich/VJexa/main/remote-config/vjexa-config.json"
        ));
        assert!(!is_allowed_https_updater_url("http://github.com/foo/bar"));
        assert!(!is_allowed_https_updater_url("https://evil.example.com/latest.json"));
        assert!(!is_allowed_https_updater_url("https://user:pass@github.com/foo/bar"));
        assert!(!is_allowed_https_updater_url("https://evil.com\\@github.com/foo"));
    }

    #[test]
    fn normalize_cli_media_arg_prefixes_leading_dash_relative_paths() {
        assert_eq!(normalize_cli_media_arg("-clip.mp4"), "./-clip.mp4");
        assert_eq!(normalize_cli_media_arg("clip.mp4"), "clip.mp4");
        assert_eq!(normalize_cli_media_arg("/tmp/-clip.mp4"), "/tmp/-clip.mp4");
    }

    #[test]
    fn resolve_target_monitor_index_falls_back_to_primary() {
        assert_eq!(resolve_target_monitor_index(0, 0, None), None);
        assert_eq!(resolve_target_monitor_index(2, 1, Some(0)), Some(1));
        assert_eq!(resolve_target_monitor_index(2, 5, Some(1)), Some(1));
        assert_eq!(resolve_target_monitor_index(2, 5, None), Some(0));
        assert_eq!(resolve_target_monitor_index(1, 3, Some(4)), Some(0));
    }

    #[test]
    fn canonicalize_allowed_media_file_rejects_non_media_and_missing_files() {
        let dir = unique_test_dir("asset_scope");
        let video = dir.join("clip.mp4");
        let secret = dir.join("notes.txt");
        fs::write(&video, b"ok").unwrap();
        fs::write(&secret, b"no").unwrap();

        assert!(canonicalize_allowed_media_file(&video).is_some());
        assert!(canonicalize_allowed_media_file(&secret).is_none());
        assert!(canonicalize_allowed_media_file(&dir.join("missing.mp4")).is_none());
        assert!(canonicalize_allowed_media_file(&dir).is_none());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn strip_windows_verbatim_str_normalizes_drive_and_unc_paths() {
        assert_eq!(
            strip_windows_verbatim_str(r"\\?\C:\Users\VJ\loop.mp4"),
            r"C:\Users\VJ\loop.mp4"
        );
        assert_eq!(
            strip_windows_verbatim_str(r"\\?\D:\Shows\clip.mov"),
            r"D:\Shows\clip.mov"
        );
        assert_eq!(
            strip_windows_verbatim_str(r"\\?\UNC\server\share\visuals\bg.mp4"),
            r"\\server\share\visuals\bg.mp4"
        );
        assert_eq!(
            strip_windows_verbatim_str(r"C:\already\normal.mp4"),
            r"C:\already\normal.mp4"
        );
        assert_eq!(
            strip_windows_verbatim_str("/home/vj/clip.mp4"),
            "/home/vj/clip.mp4"
        );
        assert_eq!(
            strip_windows_verbatim_str(r"\\?\GLOBALROOT\Device\HarddiskVolume1\clip.mp4"),
            r"\\?\GLOBALROOT\Device\HarddiskVolume1\clip.mp4"
        );
    }

    #[test]
    fn main_window_state_round_trips_and_clamps_bounds() {
        let state = MainWindowState {
            width: 1600,
            height: 900,
            x: 120,
            y: 80,
            maximized: false,
        };
        let json = serde_json::to_string(&state).unwrap();
        assert_eq!(parse_window_state_json(&json), Some(state));

        let tiny = parse_window_state_json(
            r#"{"width":300,"height":200,"x":10,"y":20,"maximized":true}"#,
        )
        .unwrap();
        assert_eq!(tiny.width, MIN_MAIN_WINDOW_WIDTH);
        assert_eq!(tiny.height, MIN_MAIN_WINDOW_HEIGHT);
        assert!(tiny.maximized);

        let huge = parse_window_state_json(
            r#"{"width":99999,"height":99999,"x":0,"y":0,"maximized":false}"#,
        )
        .unwrap();
        assert_eq!(huge.width, MAX_MAIN_WINDOW_WIDTH);
        assert_eq!(huge.height, MAX_MAIN_WINDOW_HEIGHT);

        assert_eq!(parse_window_state_json("{bad json"), None);
        let oversized = " ".repeat((MAX_WINDOW_STATE_BYTES as usize) + 1);
        assert_eq!(parse_window_state_json(&oversized), None);
    }

    #[test]
    fn main_window_state_ignores_minimized_and_preserves_normal_bounds_when_maximized() {
        let normal = MainWindowState {
            width: 1440,
            height: 860,
            x: 100,
            y: 60,
            maximized: false,
        };
        // Minimized events must be ignored completely.
        assert_eq!(
            apply_window_state_update(normal, true, false, Some((-32000, -32000)), Some((160, 28))),
            None
        );

        // Maximizing sets maximized=true without overwriting saved normal bounds.
        let maxed = apply_window_state_update(
            normal,
            false,
            true,
            Some((0, 0)),
            Some((1920, 1080)),
        )
        .unwrap();
        assert!(maxed.maximized);
        assert_eq!(maxed.width, 1440);
        assert_eq!(maxed.height, 860);
        assert_eq!(maxed.x, 100);
        assert_eq!(maxed.y, 60);

        // Repeated maximized move/resize events stay no-op.
        assert_eq!(
            apply_window_state_update(maxed, false, true, Some((-8, -8)), Some((1920, 1080))),
            None
        );

        // Un-maximizing restores tracking of normal bounds.
        let restored = apply_window_state_update(
            maxed,
            false,
            false,
            Some((150, 90)),
            Some((1500, 920)),
        )
        .unwrap();
        assert!(!restored.maximized);
        assert_eq!(restored.width, 1500);
        assert_eq!(restored.height, 920);
        assert_eq!(restored.x, 150);
        assert_eq!(restored.y, 90);
    }

    #[test]
    fn main_window_state_resets_offscreen_unplugged_monitor_bounds() {
        let monitors = vec![MonitorRect {
            x: 0,
            y: 0,
            width: 1920,
            height: 1080,
        }];
        let on_screen = MainWindowState {
            width: 1440,
            height: 860,
            x: 200,
            y: 100,
            maximized: false,
        };
        let (ok, has_pos) = validate_window_rect_on_monitors(on_screen, &monitors);
        assert!(has_pos);
        assert_eq!(ok, on_screen);

        let unplugged = MainWindowState {
            width: 1440,
            height: 860,
            x: 2400,
            y: 120,
            maximized: true,
        };
        let (reset, has_reset_pos) = validate_window_rect_on_monitors(unplugged, &monitors);
        assert!(has_reset_pos);
        assert_eq!(reset.x, (1920 - 1440) / 2);
        assert_eq!(reset.y, (1080 - 860) / 2);
        assert!(reset.maximized);

        let (_, empty_has_pos) = validate_window_rect_on_monitors(on_screen, &[]);
        assert!(!empty_has_pos);
    }
}
