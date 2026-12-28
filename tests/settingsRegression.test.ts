import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi, afterEach } from 'vitest';
import {
  DEFAULT_OUTPUT_SETTINGS,
  computeModePreferHw,
  normalizeComputeMode,
  sanitizeOutputSettings,
  saveLocalPreferences,
} from '../src/lib/media';
import { resolvePreviewConfig } from '../src/lib/performance';
import {
  formatActiveCompositorBadge,
  formatHardwareDecodeSummary,
  formatNativeHwDecodeLabel,
  formatNativeVideoPipelineLabel,
  formatVisibleLayersSummary,
} from '../src/components/SettingsDialog';
import { nativeSavePreferences, nativeSetOutputAlwaysOnTop } from '../src/lib/tauriBridge';
import { PlaybackEngine } from '../src/engine/PlaybackEngine';
import type { EngineCapabilities, NativeRendererDiagnostics, OutputSettings } from '../src/types';

function readProjectFile(relPath: string): string {
  return readFileSync(resolve(process.cwd(), relPath), 'utf8');
}

afterEach(() => {
  vi.restoreAllMocks();
  delete (globalThis as { window?: unknown }).window;
});

describe('Settings sanitization & persistence', () => {
  it('round-trips every OutputSettings field without dropping or resetting values', () => {
    const custom: OutputSettings = {
      width: 3840,
      height: 2160,
      fitMode: 'cover',
      defaultTransitionMs: 2000,
      selectedMonitorId: 'monitor-2',
      maxLayers: 12,
      confirmDeletes: false,
      gridSize: 'large',
      autosaveEnabled: false,
      outputEngine: 'webview2',
      computeMode: 'cpu',
      performanceMode: 'low-end',
      outputAlwaysOnTop: false,
      ecoPreviewWhileOutputOpen: false,
      permissions: { mic: 'allow', camera: 'deny', midi: 'allow' },
      audioInputDeviceId: 'mic-usb-01',
      audioInputSensitivity: 2.35,
      askAudioDeviceOnStart: false,
      outputMapping: {
        ...DEFAULT_OUTPUT_SETTINGS.outputMapping,
        enabled: true,
        testPattern: true,
        softEdgeLeft: 0.15,
        softEdgeGamma: 2.2,
      },
      spoutEnabled: true,
      spoutSenderName: 'Stage Left Out',
      ndiEnabled: true,
      ndiSenderName: 'Main LED NDI',
    };

    const sanitized = sanitizeOutputSettings(custom);
    expect(sanitized).toEqual(custom);
  });

  it('clamps invalid values safely without throwing', () => {
    const sanitized = sanitizeOutputSettings({
      width: 10,
      height: 99999,
      defaultTransitionMs: -500,
      maxLayers: 99,
      audioInputSensitivity: 50,
      computeMode: 'invalid' as OutputSettings['computeMode'],
      performanceMode: 'turbo' as OutputSettings['performanceMode'],
      spoutSenderName: '   ',
      ndiSenderName: 'x'.repeat(120),
    });

    expect(sanitized.width).toBe(320);
    expect(sanitized.height).toBe(4320);
    expect(sanitized.defaultTransitionMs).toBe(0);
    expect(sanitized.maxLayers).toBe(16);
    expect(sanitized.audioInputSensitivity).toBe(3.0);
    expect(sanitized.computeMode).toBe('auto');
    expect(sanitized.performanceMode).toBe('high');
    expect(sanitized.spoutSenderName).toBe('VJexa Output');
    expect(sanitized.ndiSenderName.length).toBe(64);
  });

  it('saveLocalPreferences returns true on success and false when storage throws', () => {
    const storage = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storage.set(k, v);
      },
      removeItem: (k: string) => {
        storage.delete(k);
      },
      clear: () => storage.clear(),
    });

    expect(saveLocalPreferences(DEFAULT_OUTPUT_SETTINGS)).toBe(true);
    expect(storage.size).toBe(1);

    vi.stubGlobal('localStorage', {
      getItem: () => null,
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
      removeItem: () => {},
      clear: () => {},
    });

    expect(saveLocalPreferences(DEFAULT_OUTPUT_SETTINGS)).toBe(false);
    vi.unstubAllGlobals();
  });

  it('nativeSavePreferences and nativeSetOutputAlwaysOnTop propagate IPC failures honestly', async () => {
    const invoke = vi.fn().mockRejectedValue(new Error('disk read-only'));
    (globalThis as { window?: unknown }).window = {
      __TAURI_INTERNALS__: { invoke },
    };

    const saveRes = await nativeSavePreferences(DEFAULT_OUTPUT_SETTINGS);
    expect(saveRes.ok).toBe(false);
    expect(saveRes.error).toContain('disk read-only');

    const topRes = await nativeSetOutputAlwaysOnTop(false);
    expect(topRes.ok).toBe(false);
    expect(topRes.error).toContain('disk read-only');

    invoke.mockResolvedValue(undefined);
    expect(await nativeSavePreferences(DEFAULT_OUTPUT_SETTINGS)).toEqual({ ok: true });
    expect(await nativeSetOutputAlwaysOnTop(true)).toEqual({ ok: true });
    expect(invoke).toHaveBeenCalledWith('set_output_always_on_top', { alwaysOnTop: true });
  });

  it('nativeSavePreferences and nativeSetOutputAlwaysOnTop succeed cleanly outside Tauri', async () => {
    expect(await nativeSavePreferences(DEFAULT_OUTPUT_SETTINGS)).toEqual({ ok: true });
    expect(await nativeSetOutputAlwaysOnTop(false)).toEqual({ ok: true });
  });
});

describe('Settings runtime mapping', () => {
  it('computeModePreferHw and normalizeComputeMode map auto/gpu/cpu accurately', () => {
    expect(normalizeComputeMode('auto')).toBe('auto');
    expect(normalizeComputeMode('gpu')).toBe('gpu');
    expect(normalizeComputeMode('cpu')).toBe('cpu');
    expect(normalizeComputeMode(undefined)).toBe('auto');
    expect(computeModePreferHw('auto')).toBe(true);
    expect(computeModePreferHw('gpu')).toBe(true);
    expect(computeModePreferHw('cpu')).toBe(false);
  });

  it('resolvePreviewConfig honors ecoPreviewWhileOutputOpen live', () => {
    const ecoOn = resolvePreviewConfig({
      outputOpen: true,
      ecoPreviewWhileOutputOpen: true,
      width: 1920,
      height: 1080,
      profile: { previewFpsCap: undefined },
    });
    expect(ecoOn).toEqual({ width: 960, height: 540, fpsCap: 30 });

    const ecoLow = resolvePreviewConfig({
      outputOpen: true,
      ecoPreviewWhileOutputOpen: true,
      width: 1920,
      height: 1080,
      profile: { previewFpsCap: 15 },
    });
    expect(ecoLow).toEqual({ width: 960, height: 540, fpsCap: 15 });

    const ecoOff = resolvePreviewConfig({
      outputOpen: true,
      ecoPreviewWhileOutputOpen: false,
      width: 1920,
      height: 1080,
      profile: { previewFpsCap: undefined },
    });
    expect(ecoOff).toEqual({ width: 1280, height: 720, fpsCap: undefined });
  });
});

describe('Settings wiring invariants (React & Rust)', () => {
  it('guards startup disk preference load against overwriting user edits and syncs compute/external IO to Rust', () => {
    const app = readProjectFile('src/App.tsx');
    expect(app).toContain('settingsModifiedByUserRef');
    expect(app).toContain('if (settingsModifiedByUserRef.current) return;');
    expect(app).toContain('nativeSetComputeMode(normalizeComputeMode(finalPrefs.computeMode))');
    expect(app).toContain('nativeSetExternalVideoIoConfig({');
    expect(app).toContain(
      "useState<'output' | 'shortcuts' | 'preferences' | 'engine' | 'remote' | 'updates'>"
    );
  });

  it('applies outputEngine, selectedMonitorId, outputAlwaysOnTop, and remote SET_FIT_MODE live', () => {
    const app = readProjectFile('src/App.tsx');
    expect(app).toContain('const performOpenOutput = useCallback(async (overrideSettings?: OutputSettings)');
    expect(app).toContain('nativeSetOutputAlwaysOnTop(next.outputAlwaysOnTop !== false)');
    expect(app).toContain('if (engineChanged)');
    expect(app).toContain('else if (monitorChanged || sizeChanged)');
    expect(app).toContain("case 'SET_FIT_MODE':");
    expect(app).toContain('engine.setOutputConfig(next.width, next.height, next.fitMode);');
  });

  it('SettingsDialog tracks dirty edits through updateDraft and exposes ecoPreview & computeMode controls', () => {
    const dialog = readProjectFile('src/components/SettingsDialog.tsx');
    const directSetCalls = dialog.match(/\bsetDraftSettings\(/g) ?? [];
    // Only updateDraft helper and incoming-prop sync useEffect may call setDraftSettings directly.
    expect(directSetCalls.length).toBe(2);
    expect(dialog).toContain('ecoPreviewWhileOutputOpen !== false');
    expect(dialog).toContain('draftSettings.computeMode');
  });

  it('MobileRemoteTab renders 2-column QR + PIN/Server/Setup/Android UI and surfaces start/stop errors', () => {
    const tab = readProjectFile('src/components/MobileRemoteTab.tsx');
    expect(tab).toContain('QRCode.toCanvas');
    expect(tab).toContain('REMOTE_DEFAULT_PORT');
    expect(tab).toContain('localError');
    expect(tab).toContain('status.pin');
    expect(tab).toContain('md:grid-cols-[auto_1fr]');
    expect(tab).toContain('Server Address');
    expect(tab).toContain('Quick Setup');
    expect(tab).toContain('https://play.google.com/store/apps/details?id=com.vjexa.app');
    expect(tab).toContain('rel="noopener noreferrer"');
    expect(tab).not.toContain('window.open');
    expect(tab).not.toContain('window.alert');
    expect(tab).not.toContain('netsh advfirewall');
    expect(tab).not.toContain('Desktop IP');
  });

  it('MobileStudio Connect tab renders Manual Server Address, Quick Setup, and Windows Store card safely', () => {
    const mobile = readProjectFile('src/components/MobileStudio.tsx');
    expect(mobile).toContain('mobile-manual-server-address');
    expect(mobile).toContain('parseRemoteConnectionString(trimmed, remotePort)');
    expect(mobile).toContain('Quick Setup');
    expect(mobile).toContain('Get VJexa for Windows');
    expect(mobile).toContain('https://apps.microsoft.com/detail/9NS7X97V882P');
    expect(mobile).toContain('rel="noopener noreferrer"');
    expect(mobile).not.toContain('window.open');
    expect(mobile).not.toContain('window.alert');
  });

  it('PlaybackEngine.getMetrics counts only playing video layers in playingVideos', () => {
    const engine = new PlaybackEngine();
    (engine as unknown as { layers: Array<Record<string, unknown>> }).layers = [
      { mediaType: 'video', playing: true },
      { mediaType: 'video', playing: false },
      { mediaType: 'audio', playing: true },
      { mediaType: 'audio', playing: true, visualizerConfig: { source: 'mic' } },
      { mediaType: 'image', playing: false },
      { mediaType: 'camera', playing: true },
    ];
    const metrics = engine.getMetrics();
    expect(metrics.activeLayers).toBe(6);
    expect(metrics.playingVideos).toBe(1);
    expect(metrics.imageLayers).toBe(1);
    engine.dispose();
  });

  it('Rust backend defines and registers set_output_always_on_top -> PresenterCommand::SetAlwaysOnTop', () => {
    const libRs = readProjectFile('src-tauri/src/lib.rs');
    const modRs = readProjectFile('src-tauri/src/native_engine/mod.rs');
    const backendRs = readProjectFile('src-tauri/src/native_engine/d3d11_backend.rs');

    expect(libRs).toContain('fn set_output_always_on_top(');
    expect(libRs).toContain('set_output_always_on_top,');
    expect(modRs).toContain('pub fn set_native_always_on_top(&self, always_on_top: bool)');
    expect(modRs).toContain('PresenterCommand::SetAlwaysOnTop(always_on_top)');
    expect(backendRs).toContain('SetAlwaysOnTop(bool),');
    expect(backendRs).toContain('PresenterCommand::SetAlwaysOnTop(val) =>');
  });

  it('enables full native default stack in Cargo.toml and high-perf native defaults in TS', () => {
    const cargo = readProjectFile('src-tauri/Cargo.toml');
    expect(cargo).toContain(
      'default = ["hap", "native-audio", "native-directwrite", "d3d11va-mf", "spout", "ndi"]'
    );
    expect(DEFAULT_OUTPUT_SETTINGS.outputEngine).toBe('d3d11');
    expect(DEFAULT_OUTPUT_SETTINGS.performanceMode).toBe('high');
    expect(DEFAULT_OUTPUT_SETTINGS.outputAlwaysOnTop).toBe(true);
    expect(computeModePreferHw(DEFAULT_OUTPUT_SETTINGS.computeMode)).toBe(true);
  });

  it('re-syncs immediately when d3d11va-mf fails, resizes output live, and protects PreviewMirror/HLSL/URI invariants', () => {
    const app = readProjectFile('src/App.tsx');
    expect(app).toContain('d3d11HwRetryTick');
    expect(app).toContain('setD3d11HwRetryTick((n) => n + 1)');
    expect(app).toContain('else if (monitorChanged || sizeChanged)');
    expect(app).toContain("nativeMirrorFpsCap={perfProfile.tier === 'low-end' ? 15 : 30}");

    const sceneCanvas = readProjectFile('src/components/SceneCanvas.tsx');
    expect(sceneCanvas).toContain("const [visibleBackend, setVisibleBackend] = useState<'webgl' | 'canvas2d'>('canvas2d')");
    expect(sceneCanvas).toContain("style={{ display: visibleBackend === 'webgl' ? 'block' : 'none' }}");

    const remoteOut = readProjectFile('src/components/RemoteOutputWindow.tsx');
    expect(remoteOut).toContain("const [visibleBackend, setVisibleBackend] = useState<'webgl' | 'canvas2d'>('canvas2d')");

    const backendRs = readProjectFile('src-tauri/src/native_engine/d3d11_backend.rs');
    const rendererRs = readProjectFile('src-tauri/src/native_engine/d3d11_renderer.rs');
    expect(rendererRs).toContain('float  screen_x : TEXCOORD1;');
    expect(backendRs).toContain('float screen_x : TEXCOORD1');
    expect(backendRs).toContain('let mirror_captured = self.capture_preview_mirror_if_due(');
    expect(backendRs).toContain('has_visible_content,');
    expect(backendRs).toContain('force_mirror_capture,');
    expect(backendRs).toContain('effective_preview_fps(0, GpuClass::DedicatedNvidia), 30');

    const decoderRs = readProjectFile('src-tauri/src/native_engine/d3d11va_decoder.rs');
    const poolRs = readProjectFile('src-tauri/src/native_engine/layer_pool.rs');
    expect(decoderRs).toContain('fn percent_decode_uri_path(');
    expect(poolRs).toContain('fn percent_decode_source_uri(');
    expect(poolRs).toContain('strip_windows_verbatim_str');
  });

  it('re-syncs layer bindings on live set_compute_mode and keeps high defaults everywhere', () => {
    const modRs = readProjectFile('src-tauri/src/native_engine/mod.rs');
    expect(modRs).toContain('guard.layer_pool.set_hw_mf_enabled(false);');
    expect(modRs).toContain('guard.layer_pool.clear_hw_failed();');
    expect(modRs).toContain('if let Some(snap) = guard.last_engine_snapshot.clone()');

    const imgRs = readProjectFile('src-tauri/src/native_engine/image_loader.rs');
    expect(imgRs).not.toContain('.expect("entry checked present")');

    const dialog = readProjectFile('src/components/SettingsDialog.tsx');
    expect(dialog).toContain("value={draftSettings.performanceMode ?? 'high'}");

    const remoteOut = readProjectFile('src/components/RemoteOutputWindow.tsx');
    expect(remoteOut).toContain("resolvePerformanceProfile('high')");
    expect(remoteOut).toContain("snapshot.performanceMode ?? 'high'");

    const engine = readProjectFile('src/engine/PlaybackEngine.ts');
    expect(engine).toContain("private performanceMode: PerformanceMode = 'high';");
  });

  it('enforces native A/V lip-sync, queued outputMapping, visual mirror refresh, and live computeMode reset', () => {
    const audioRs = readProjectFile('src-tauri/src/native_engine/native_audio_backend.rs');
    expect(audioRs).toContain('pub const AUDIO_PREFILL_TARGET_MS: u64 = 180;');
    expect(audioRs).toContain('pub fn compute_played_position_ms(');
    expect(audioRs).toContain('pub buffered_ms: u64,');
    expect(audioRs).toContain('ring.effective_read_frames() >= prefill_target_frames');

    const backendRs = readProjectFile('src-tauri/src/native_engine/d3d11_backend.rs');
    expect(backendRs).toContain('pub fn layer_params_visually_differ(');
    expect(backendRs).toContain('if topology_changed || visual_changed {');
    expect(backendRs).toContain('layer_seek_seqs.clear();');

    const app = readProjectFile('src/App.tsx');
    expect(app).toContain('void queue.enqueue(() => nativeRendererSetOutputMapping(mapping), epoch);');
    expect(app).toContain('evaluateAvDriftSync(');
    expect(app).toContain('engine.syncAuthoritativeAudioPosition(');
    expect(app).toContain('ok = await nativeSetComputeMode(nextMode);');
  });

  it('displays honest idle vs active HW decode labels and wires rolling FPS + compositeDrawMs telemetry', () => {
    const baseDiag: NativeRendererDiagnostics = {
      d3d11Compiled: true,
      deviceCreated: true,
      adapterName: 'NVIDIA GeForce RTX 3050 Ti',
      gpuClass: 'dedicated-nvidia',
      isHardwareAdapter: true,
      nv12SrvSupported: true,
      swapchainActive: true,
      outputHwndActive: false,
      width: 1920,
      height: 1080,
      presentedFrames: 1000,
      presentedFps: 60,
      decoderFps: 60,
      compositeDrawMs: 0.42,
      clockDriftMs: 0,
      droppedLateFrames: 0,
      deviceLostRecoveries: 0,
      lastFrameFormat: 'Nv12',
      hwDecodeVerified: true,
      hwActiveSources: 1,
      activeVideoBackend: 'd3d11va-mf',
      decodedWidth: 1920,
      decodedHeight: 1080,
      surfaceWidth: 1920,
      surfaceHeight: 1088,
      lastError: null,
    };

    expect(formatNativeHwDecodeLabel(baseDiag)).toBe('Verified (1 active)');
    expect(formatNativeVideoPipelineLabel(baseDiag)).toBe('d3d11va-mf 1920x1080 (surface 1920x1088)');

    const idleHw: NativeRendererDiagnostics = {
      ...baseDiag,
      hwDecodeVerified: false,
      hwActiveSources: 0,
    };
    expect(formatNativeHwDecodeLabel(idleHw)).toBe('Idle (HW ready)');
    expect(formatNativeVideoPipelineLabel(idleHw)).toBe(
      'Idle (last: d3d11va-mf 1920x1080 (surface 1920x1088))'
    );

    const ffmpegActive: NativeRendererDiagnostics = {
      ...baseDiag,
      hwDecodeVerified: false,
      hwActiveSources: 0,
      activeVideoBackend: 'ffmpeg',
      surfaceWidth: 1920,
      surfaceHeight: 1080,
    };
    expect(formatNativeHwDecodeLabel(ffmpegActive)).toBe('Not verified / FFmpeg');
    expect(formatNativeVideoPipelineLabel(ffmpegActive)).toBe('ffmpeg 1920x1080');

    const backendRs = readProjectFile('src-tauri/src/native_engine/d3d11_backend.rs');
    expect(backendRs).toContain('pub struct RollingFpsCounter');
    expect(backendRs).toContain('pub composite_draw_ms: f64');
    const modRs = readProjectFile('src-tauri/src/native_engine/mod.rs');
    expect(modRs).toContain('if st.decoder_fps <= 0.0 && ds.decoder_fps > 0.0');
  });

  it('keeps top Hardware decode accel card consistent with Native D3D11 diagnostics across all states', () => {
    const baseNr: NativeRendererDiagnostics = {
      d3d11Compiled: true,
      deviceCreated: true,
      adapterName: 'NVIDIA GeForce RTX 3050 Ti',
      gpuClass: 'dedicated-nvidia',
      isHardwareAdapter: true,
      nv12SrvSupported: true,
      swapchainActive: true,
      outputHwndActive: false,
      width: 1920,
      height: 1080,
      presentedFrames: 1200,
      presentedFps: 60,
      decoderFps: 30,
      compositeDrawMs: 0.28,
      clockDriftMs: 0,
      droppedLateFrames: 0,
      deviceLostRecoveries: 0,
      lastFrameFormat: 'Nv12',
      hwDecodeVerified: true,
      hwActiveSources: 1,
      activeVideoBackend: 'd3d11va-mf',
      decodedWidth: 1920,
      decodedHeight: 1080,
      surfaceWidth: 1920,
      surfaceHeight: 1088,
      lastError: null,
    };

    const makeCaps = (nr: NativeRendererDiagnostics | undefined, legacyVerified = false): EngineCapabilities => ({
      runtime: 'tauri',
      platform: 'windows',
      ffmpegAvailable: true,
      ffmpegVersion: 'n8.1',
      ffmpegSource: 'bundled',
      ffprobeAvailable: true,
      ffprobeVersion: 'n8.1',
      ffprobeSource: 'bundled',
      canAutoInstall: false,
      nativeHardwareAccelVerified: legacyVerified,
      notes: [],
      nativeRenderer: nr,
    });

    // Active D3D11VA / Media Foundation HW decode (concise label + full tooltip)
    expect(formatHardwareDecodeSummary(makeCaps(baseNr, false), 'd3d11')).toEqual({
      value: 'Verified (D3D11VA · 1 active)',
      title: 'Verified (D3D11VA / Media Foundation, 1 active)',
      badge: 'GPU',
    });

    // Multi-source active D3D11VA
    expect(
      formatHardwareDecodeSummary(makeCaps({ ...baseNr, hwActiveSources: 3 }, false), 'd3d11')
    ).toEqual({
      value: 'Verified (D3D11VA · 3 active)',
      title: 'Verified (D3D11VA / Media Foundation, 3 active)',
      badge: 'GPU',
    });

    // Idle HW adapter with no active video
    expect(
      formatHardwareDecodeSummary(
        makeCaps({ ...baseNr, hwDecodeVerified: false, hwActiveSources: 0 }),
        'd3d11'
      )
    ).toEqual({
      value: 'Ready (D3D11VA — idle)',
      badge: 'GPU',
    });

    // HAP GPU backend
    expect(
      formatHardwareDecodeSummary(
        makeCaps({ ...baseNr, hwDecodeVerified: false, hwActiveSources: 0, activeVideoBackend: 'hap' }),
        'd3d11'
      )
    ).toEqual({
      value: 'Verified (HAP GPU)',
      badge: 'GPU',
    });

    // FFmpeg CPU fallback (with reason stored in tooltip)
    expect(
      formatHardwareDecodeSummary(
        makeCaps({
          ...baseNr,
          hwDecodeVerified: false,
          hwActiveSources: 0,
          activeVideoBackend: 'ffmpeg',
          hwFallbackReason: 'codec unsupported',
        }),
        'd3d11'
      )
    ).toEqual({
      value: 'Software (FFmpeg CPU)',
      title: 'Software (FFmpeg CPU — codec unsupported)',
      badge: null,
    });

    // FFmpeg CPU fallback (without reason)
    expect(
      formatHardwareDecodeSummary(
        makeCaps({
          ...baseNr,
          hwDecodeVerified: false,
          hwActiveSources: 0,
          activeVideoBackend: 'ffmpeg',
          hwFallbackReason: undefined,
        }),
        'd3d11'
      )
    ).toEqual({
      value: 'Software (FFmpeg CPU)',
      title: 'Software (FFmpeg CPU)',
      badge: null,
    });

    // WARP software adapter
    expect(
      formatHardwareDecodeSummary(
        makeCaps({
          ...baseNr,
          isHardwareAdapter: false,
          hwDecodeVerified: false,
          hwActiveSources: 0,
          activeVideoBackend: null,
        }),
        'd3d11'
      )
    ).toEqual({
      value: 'Software (WARP)',
      title: 'Software (WARP / FFmpeg CPU)',
      badge: null,
    });

    // WebView2 engine active
    expect(
      formatHardwareDecodeSummary(
        makeCaps({ ...baseNr, swapchainActive: false, hwDecodeVerified: false, hwActiveSources: 0 }, false),
        'webgl'
      )
    ).toEqual({
      value: 'Not verified (HTML5 / subprocess)',
      badge: null,
    });

    // Null capabilities fallback
    expect(formatHardwareDecodeSummary(null, 'canvas2d')).toEqual({
      value: 'Not verified (HTML5 / subprocess)',
      badge: null,
    });

    // Active compositor GPU badge rules
    expect(formatActiveCompositorBadge('webgl', null)).toBe('GPU');
    expect(formatActiveCompositorBadge('d3d11', makeCaps(baseNr))).toBe('GPU');
    expect(formatActiveCompositorBadge('d3d11', null)).toBe('GPU');
    expect(
      formatActiveCompositorBadge('d3d11', makeCaps({ ...baseNr, isHardwareAdapter: false }))
    ).toBeNull();
    expect(formatActiveCompositorBadge('canvas2d', makeCaps(baseNr))).toBeNull();

    // Visible / Culled readout rules for Native D3D11 vs WebView2
    expect(
      formatVisibleLayersSummary({
        compositorBackend: 'd3d11',
        visibleLayers: 0,
        culledLayers: 0,
        activeLayers: 2,
      })
    ).toBe('2 active (Native D3D11)');
    expect(
      formatVisibleLayersSummary({
        compositorBackend: 'd3d11',
        visibleLayers: 0,
        culledLayers: 0,
        activeLayers: 0,
      })
    ).toBe('0 visible, 0 culled');
    expect(
      formatVisibleLayersSummary({
        compositorBackend: 'webgl',
        visibleLayers: 3,
        culledLayers: 1,
        activeLayers: 4,
      })
    ).toBe('3 visible, 1 culled');
  });
});

