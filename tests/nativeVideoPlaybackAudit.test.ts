import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = resolve(process.cwd());
const read = (rel: string) => readFileSync(resolve(root, rel), 'utf8');

describe('Native Windows Video Playback Deep Audit Regressions', () => {
  const d3d11Backend = read('src-tauri/src/native_engine/d3d11_backend.rs');
  const d3d11vaDecoder = read('src-tauri/src/native_engine/d3d11va_decoder.rs');
  const ffmpegDecoder = read('src-tauri/src/native_engine/decoder.rs');
  const cargoToml = read('src-tauri/Cargo.toml');
  const tauriBridge = read('src/lib/tauriBridge.ts');
  const settingsDialog = read('src/components/SettingsDialog.tsx');

  it('validates actual D3D11VA surface descriptors before CopySubresourceRegion', () => {
    expect(d3d11Backend).toContain('pub fn validate_and_compute_hw_copy_box(');
    expect(d3d11Backend).toContain('src_desc.SampleDesc.Count');
    expect(d3d11Backend).toContain('src_desc.ArraySize');
    expect(d3d11Backend).toContain('src_desc.MipLevels');
    expect(d3d11Backend).toContain('hw.crop_x');
    expect(d3d11Backend).toContain('hw.crop_y');
    expect(d3d11Backend).toContain('d3d11va-mf surface copy rejected:');
    expect(d3d11Backend).toContain('D3D11_FORMAT_SUPPORT_SHADER_SAMPLE');
  });

  it('handles MF apertures, STREAMTICK, VP=1 fallback, and bounded loop-wrap decode', () => {
    expect(d3d11vaDecoder).toContain('MF_MT_MINIMUM_DISPLAY_APERTURE');
    expect(d3d11vaDecoder).toContain('MF_MT_GEOMETRIC_APERTURE');
    expect(d3d11vaDecoder).toContain('pub fn parse_mf_video_area(');
    expect(d3d11vaDecoder).toContain('pub fn resolve_visible_aperture_rect(');
    expect(d3d11vaDecoder).toContain('pub fn compute_aperture_uv_scale(');
    expect(d3d11vaDecoder).toContain('MF_SOURCE_READERF_STREAMTICK');
    expect(d3d11vaDecoder).toContain('retrying with ENABLE_VIDEO_PROCESSING=1');
    expect(d3d11vaDecoder).toContain('self.seek_100ns(restart_pos)?;');
    expect(d3d11vaDecoder).toContain('return self.read_next_frame_inner(false);');
  });

  it('guards against stuck MF readers and propagates playing seek failures', () => {
    expect(d3d11vaDecoder).toContain('pub struct HwStuckWatchdog');
    expect(d3d11Backend).toContain('stuck_watchdog: HwStuckWatchdog');
    expect(d3d11Backend).toContain('stalled producing frames for >{}ms while playing');
    expect(d3d11Backend).toContain('match entry.reader.seek_100ns(target_100ns)');
    expect(ffmpegDecoder).toContain('[VJexa FFmpeg]');
  });

  it('uses a high-resolution Windows waitable timer and PTS deadline sleep with zero new Cargo crates', () => {
    expect(d3d11Backend).toContain('struct HighResFrameTimer');
    expect(d3d11Backend).toContain('CreateWaitableTimerExW');
    expect(d3d11Backend).toContain('CREATE_WAITABLE_TIMER_HIGH_RESOLUTION');
    expect(d3d11Backend).toContain('frame_timer.sleep_ms(wait);');
    expect(d3d11Backend).toContain('pub fn compute_frame_deadline_wait_ms(');
    expect(d3d11Backend).toContain('p.compute_hw_wait_ms(&binding.source_key, Instant::now())');
    expect(d3d11Backend).not.toContain('min_sleep_ms = min_sleep_ms.min(4);');
    expect(d3d11Backend).toContain('if topology_changed || visual_changed {\n                                force_mirror_capture = true;');
    // Confirm Cargo.toml does not require Win32_System_Threading or Win32_Media
    expect(cargoToml).not.toContain('Win32_System_Threading');
  });

  it('exposes truthful active video backend and decoded vs surface dimensions to diagnostics UI', () => {
    expect(d3d11Backend).toContain('pub active_video_backend: Option<String>');
    expect(d3d11Backend).toContain('pub decoded_width: u32');
    expect(d3d11Backend).toContain('pub surface_width: u32');
    expect(tauriBridge).toContain('activeVideoBackend: raw.active_video_backend ?? null');
    expect(tauriBridge).toContain('decodedWidth: raw.decoded_width ?? 0');
    expect(tauriBridge).toContain('surfaceWidth: raw.surface_width ?? 0');
    expect(settingsDialog).toContain('Video pipeline:');
  });

  it('tracks D3D11 VIDEO_SUPPORT, enables ID3D11Multithread early, skips HW polling on FFmpeg fallback, and filters MP4 video tracks for native audio', () => {
    const modRs = read('src-tauri/src/native_engine/mod.rs');
    const audioRs = read('src-tauri/src/native_engine/native_audio_backend.rs');

    expect(d3d11Backend).toContain('pub video_support_enabled: bool');
    expect(d3d11Backend).toContain('video_support_enabled = true;');
    expect(d3d11Backend).toContain('ID3D11Multithread');
    expect(d3d11Backend).toContain('SetMultithreadProtected(true)');
    expect(d3d11Backend).toContain('pub fn should_poll_hw_mf(');
    expect(d3d11Backend).toContain('record_empty_and_check_with_hard_cap(');
    expect(d3d11Backend).toContain('notified_hw_fallback_keys.clear();');

    expect(d3d11vaDecoder).toContain('has_read_any_sample');
    expect(d3d11vaDecoder).toContain('HW_STUCK_HARD_TIMEOUT_MS');

    expect(modRs).toContain('rs.video_support_enabled');
    expect(modRs).toContain('eligibility_changed = guard.layer_pool.hw_mf_enabled() != hw_mf_eligible');

    expect(audioRs).toContain('pub fn is_decodable_audio_track_meta(');
    expect(audioRs).toContain('Unsupported audio codec for native playback:');
    expect(audioRs).toContain('effective_resampled_src_rate');
    expect(cargoToml).not.toMatch(/"Win32_Media"/);
  });
});
