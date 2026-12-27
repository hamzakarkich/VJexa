import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PlaybackEngine } from '../src/engine/PlaybackEngine';

const readRepoFile = (relPath: string): string =>
  readFileSync(resolve(process.cwd(), relPath), 'utf8');

class FakeMediaElement {
  public paused = true;
  public ended = false;
  public currentTime = 0;
  public playCalls = 0;
  public pauseCalls = 0;
  public srcObject: unknown = null;

  public play(): Promise<void> {
    this.playCalls += 1;
    this.paused = false;
    return Promise.resolve();
  }

  public pause(): void {
    this.pauseCalls += 1;
    this.paused = true;
  }

  public removeAttribute(_name: string): void {}
  public load(): void {}
  public remove(): void {}
}

describe('Video playback fallback & mirrored-suspend regression tests', () => {
  it('toggles mirrored-suspended video layer using logical layer.playing state instead of paused <video>', () => {
    const prevHtmlMedia = (globalThis as Record<string, unknown>).HTMLMediaElement;
    (globalThis as Record<string, unknown>).HTMLMediaElement = FakeMediaElement;

    try {
      const engine = new PlaybackEngine();
      const layer = {
        id: 'layer-vid-1',
        name: 'Clip 1',
        clipId: 'clip-1',
        assetId: 'asset-1',
        path: 'C:\\media\\test.mp4',
        mediaType: 'video' as const,
        sourceUrl: 'file:///C:/media/test.mp4',
        zIndex: 1,
        enabled: true,
        playing: true,
        ended: false,
        fadeFactor: 1,
        loop: true,
        mute: true,
        speed: 1,
        volume: 100,
        opacity: 100,
        blendMode: 'normal' as const,
        positionMs: 1200,
        durationMs: 10000,
        effects: {
          brightness: 100,
          contrast: 100,
          saturation: 100,
          hue: 0,
          hueShiftDeg: 0,
          blur: 0,
          invert: false,
          mirror: false,
          offsetX: 0,
          offsetY: 0,
          scaleX: 1,
          scaleY: 1,
          rotationDeg: 0,
          vignette: 0,
          rgbSplit: 0,
        },
      };

      const fakeEl = new FakeMediaElement();
      fakeEl.paused = true; // Suspended by setMirroredLayerSuspend while layer.playing is true.

      const internal = engine as unknown as {
        layers: (typeof layer)[];
        elements: Map<string, FakeMediaElement>;
        mirroredSuspendedLayerIds: Set<string>;
      };
      internal.layers = [layer];
      internal.elements.set(layer.id, fakeEl);
      internal.mirroredSuspendedLayerIds.add(layer.id);

      // Clicking Pause on a playing mirrored video must pause (not call el.play()).
      engine.togglePlayPause(layer.id);
      expect(layer.playing).toBe(false);
      expect(fakeEl.playCalls).toBe(0);
      expect(fakeEl.pauseCalls).toBe(1);

      // Clicking Play again while mirrored-suspended flips layer.playing back to true without waking local decode.
      engine.togglePlayPause(layer.id);
      expect(layer.playing).toBe(true);
      expect(fakeEl.playCalls).toBe(0);

      // Once mirror suspension ends, normal <video> toggle resumes calling el.play() / el.pause().
      internal.mirroredSuspendedLayerIds.delete(layer.id);
      engine.togglePlayPause(layer.id);
      expect(layer.playing).toBe(true); // el.paused was true, so non-suspended toggle wakes element.
      expect(fakeEl.playCalls).toBe(1);

      engine.togglePlayPause(layer.id);
      expect(layer.playing).toBe(false);
      expect(fakeEl.pauseCalls).toBe(2);

      engine.dispose();
    } finally {
      if (prevHtmlMedia === undefined) {
        delete (globalThis as Record<string, unknown>).HTMLMediaElement;
      } else {
        (globalThis as Record<string, unknown>).HTMLMediaElement = prevHtmlMedia;
      }
    }
  });

  it('guards d3d11va-mf path normalization, detailed errors, and zero-dimension media types', () => {
    const src = readRepoFile('src-tauri/src/native_engine/d3d11va_decoder.rs');
    expect(src).toContain('fn normalize_mf_media_path(');
    expect(src).toContain('pub fn try_activate_hw_reader_detailed(');
    expect(src).toContain('width == 0 || height == 0');
    expect(src).toContain('MFCreateSourceReaderFromURL');
  });

  it('guards D3D11 HW copy format mismatch, paused frame-0 decode, mirror black frames, and hw_fallback_reason', () => {
    const backend = readRepoFile('src-tauri/src/native_engine/d3d11_backend.rs');
    expect(backend).toContain('pub hw_fallback_reason: Option<String>');
    expect(backend).toContain('validate_and_compute_hw_copy_box(');
    expect(backend).toContain('src_fmt_raw != expected_fmt_raw');
    expect(backend).toContain('let need_initial_frame = !self.layer_textures.contains_key(source_key);');
    expect(backend).toContain('has_visible_content');
    expect(backend).toContain('s.hw_fallback_reason = p.hw_fallback_reason_snapshot();');

    const failedClears = (backend.match(/s\.hw_failed_paths\.clear\(\);/g) ?? []).length;
    const reasonClears = (backend.match(/s\.hw_fallback_reason = None;/g) ?? []).length;
    expect(failedClears).toBeGreaterThanOrEqual(6);
    expect(reasonClears).toBeGreaterThanOrEqual(failedClears);
  });

  it('self-heals d3d11va-mf failures to FFmpeg workers inside NativeEngineManager status polls', () => {
    const modRs = readRepoFile('src-tauri/src/native_engine/mod.rs');
    expect(modRs).toContain('last_engine_snapshot: Option<crate::playback::EngineSnapshot>');
    expect(modRs).toContain('fn reconcile_hw_fallback_if_needed(');
    const invocations = (modRs.match(/Self::reconcile_hw_fallback_if_needed\(/g) ?? []).length;
    expect(invocations).toBeGreaterThanOrEqual(2);
    expect(modRs).toContain('guard.last_engine_snapshot = Some(snap.clone());');
  });

  it('keeps HLSL screen_x : TEXCOORD1 parity across all 4 composite pixel shaders', () => {
    const renderer = readRepoFile('src-tauri/src/native_engine/d3d11_renderer.rs');
    const backend = readRepoFile('src-tauri/src/native_engine/d3d11_backend.rs');
    const hap = readRepoFile('src-tauri/src/native_engine/hap_decoder.rs');

    expect(renderer).toContain('float screen_x : TEXCOORD1');
    const backendMatches = (backend.match(/float screen_x : TEXCOORD1/g) ?? []).length;
    expect(backendMatches).toBeGreaterThanOrEqual(2);
    expect(hap).toContain('float screen_x : TEXCOORD1');
  });
});
