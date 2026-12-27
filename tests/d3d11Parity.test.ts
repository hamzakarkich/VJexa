import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  applyAudioPulseToEffects,
  buildD3d11EffectsPayload,
  buildNativeMultiLayerState,
  buildNativeTextPayloads,
  buildNativeVisualizerPayloads,
  computeEffectiveBlendMode,
  computeEffectiveFade,
} from '../src/lib/d3d11Sync';
import type { LayerState } from '../src/types';

function makeLayer(overrides: Partial<LayerState> = {}): LayerState {
  return {
    id: 'layer-1',
    name: 'Layer 1',
    clipId: null,
    assetId: null,
    path: 'C:\\media\\clip.mp4',
    mediaType: 'video',
    sourceUrl: '',
    zIndex: 1,
    enabled: true,
    playing: true,
    fadeFactor: 1,
    loop: false,
    mute: false,
    speed: 1,
    volume: 100,
    opacity: 100,
    blendMode: 'normal',
    positionMs: 0,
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
    ...overrides,
  };
}

describe('Preview vs Native D3D11 transition and pulse math parity', () => {
  it('remaps fadeFactor identically to PlaybackEngine for dip-to-black and clamps invalid values', () => {
    expect(computeEffectiveFade(0.25, 'dip-to-black')).toBe(0);
    expect(computeEffectiveFade(0.5, 'dip-to-black')).toBe(0);
    expect(computeEffectiveFade(0.75, 'dip-to-black')).toBeCloseTo(0.5, 5);
    expect(computeEffectiveFade(1, 'dip-to-black')).toBe(1);
    expect(computeEffectiveFade(0.4, 'crossfade')).toBeCloseTo(0.4, 5);
    expect(computeEffectiveFade(Number.NaN, 'crossfade')).toBe(0);
    expect(computeEffectiveFade(2.5, 'crossfade')).toBe(1);
    expect(computeEffectiveFade(-0.5, 'dip-to-black')).toBe(0);
  });

  it('switches blendMode to add during additive transitions while fading and restores at rest', () => {
    expect(computeEffectiveBlendMode('screen', 0.5, 'additive')).toBe('add');
    expect(computeEffectiveBlendMode('normal', 0.99, 'additive')).toBe('add');
    expect(computeEffectiveBlendMode('screen', 1.0, 'additive')).toBe('screen');
    expect(computeEffectiveBlendMode('multiply', 0.5, 'crossfade')).toBe('multiply');
    expect(computeEffectiveBlendMode('normal', 0.5, 'dip-to-black')).toBe('normal');
  });

  it('applies exact audioPulse scale and brightness bounce matching webglCompositor', () => {
    expect(applyAudioPulseToEffects(1, 2, 1, 0)).toEqual({ scaleX: 1, scaleY: 2, brightness01: 1 });
    expect(applyAudioPulseToEffects(1, 2, 1, 0.01)).toEqual({ scaleX: 1, scaleY: 2, brightness01: 1 });
    expect(applyAudioPulseToEffects(1, 2, 1, Number.NaN)).toEqual({ scaleX: 1, scaleY: 2, brightness01: 1 });

    const boosted = applyAudioPulseToEffects(1, 2, 1, 1.0);
    expect(boosted.scaleX).toBeCloseTo(1.045, 5);
    expect(boosted.scaleY).toBeCloseTo(2.09, 5);
    expect(boosted.brightness01).toBeCloseTo(1.35, 5);
  });

  it('applies audioPulse, additive transition, and NDC Y/rotation sign parity in single-layer effects payload', () => {
    const layer = makeLayer({
      fadeFactor: 0.6,
      blendMode: 'screen',
      effects: {
        ...makeLayer().effects,
        offsetX: 20,
        offsetY: 25,
        rotationDeg: 45,
        scaleX: 1,
        scaleY: 1,
        brightness: 100,
      },
    });
    const fx = buildD3d11EffectsPayload(layer, 0.5, null, 0.5, 'additive');
    expect(fx.blendMode).toBe('add');
    expect(fx.offsetX).toBeCloseTo(0.4, 5);
    expect(fx.offsetY).toBeCloseTo(-0.5, 5);
    expect(fx.rotationRad).toBeCloseTo(-Math.PI / 4, 5);
    expect(fx.scaleX).toBeCloseTo(1.0225, 5);
    expect(fx.scaleY).toBeCloseTo(1.0225, 5);
    expect(fx.brightness).toBeCloseTo(1.175, 5);
  });

  it('propagates position_ms, speed, audioPulse, and dip-to-black/additive into multi-layer payload', () => {
    const layer = makeLayer({
      positionMs: 12345.6,
      speed: 1.5,
      fadeFactor: 0.75,
      blendMode: 'normal',
    });
    const dip = buildNativeMultiLayerState(layer, null, 1.0, 'dip-to-black', 5);
    expect(dip.fade_factor).toBeCloseTo(0.5, 5);
    expect(dip.blend_mode).toBe('normal');
    expect(dip.position_ms).toBe(12346);
    expect(dip.speed).toBe(1.5);
    expect(dip.seek_seq).toBe(5);
    expect(dip.scale_x).toBeCloseTo(1.045, 5);
    expect(dip.brightness).toBeCloseTo(135, 4);

    const add = buildNativeMultiLayerState(layer, null, 0, 'additive');
    expect(add.fade_factor).toBeCloseTo(0.75, 5);
    expect(add.blend_mode).toBe('add');
    expect(add.seek_seq).toBe(0);

    const clamped = buildNativeMultiLayerState(
      makeLayer({ positionMs: -100, speed: 99 }),
      null,
      0,
      'crossfade',
      -3
    );
    expect(clamped.position_ms).toBe(0);
    expect(clamped.speed).toBe(4);
    expect(clamped.seek_seq).toBe(0);
    expect(buildNativeMultiLayerState(layer, null, 0, 'crossfade', 3.9).seek_seq).toBe(3);
  });

  it('applies audioMod opacity and transitionType to visualizer and text overlay payloads', () => {
    const modFrame = { bass: 1.0, mid: 0, high: 0, energy: 1.0, beat: 1.0 };
    const viz = makeLayer({
      id: 'viz-1',
      mediaType: 'audio',
      zIndex: 2,
      opacity: 100,
      fadeFactor: 0.75,
      blendMode: 'screen',
      audioMod: {
        enabled: true,
        source: 'bass',
        opacityAmount: 0.4,
        scaleAmount: 0,
        rotationDegAmount: 0,
        hueShiftDegAmount: 0,
        rgbSplitAmount: 0,
      },
    });
    const vizOut = buildNativeVisualizerPayloads([viz], undefined, {
      blackout: false,
      masterOpacity: 100,
      audioFrame: { bass: 0.5, mid: 0, high: 0, energy: 0.5, beat: 0 },
      transitionType: 'additive',
    });
    expect(vizOut).toHaveLength(1);
    expect(vizOut[0].blend_mode).toBe('add');
    // base = 0.75, mod = 1 - 0.4 * (1 - 0.5) = 0.8 => 0.6
    expect(vizOut[0].opacity).toBeCloseTo(0.6, 4);

    const dipHiddenViz = buildNativeVisualizerPayloads([viz], undefined, {
      blackout: false,
      masterOpacity: 100,
      audioFrame: modFrame,
      transitionType: 'dip-to-black',
    });
    expect(dipHiddenViz[0].opacity).toBeCloseTo(0.5, 4);

    const text = makeLayer({
      id: 'txt-1',
      mediaType: 'text',
      zIndex: 5,
      opacity: 100,
      fadeFactor: 0.25,
      blendMode: 'normal',
      textConfig: {
        text: 'مرحبا Live',
        fontSize: 56,
        color: '#ffffff',
        bgColor: '#000000',
        bgOpacity: 70,
        align: 'center',
        position: 'bottom',
      },
      audioMod: {
        enabled: true,
        source: 'bass',
        opacityAmount: 0.5,
        scaleAmount: 0,
        rotationDegAmount: 0,
        hueShiftDegAmount: 0,
        rgbSplitAmount: 0,
      },
    });
    // dip-to-black at fadeFactor=0.25 => effectiveFade = 0 => culled
    expect(
      buildNativeTextPayloads([text], {
        blackout: false,
        masterOpacity: 100,
        audioFrame: modFrame,
        transitionType: 'dip-to-black',
      })
    ).toEqual([]);

    const textSilent = buildNativeTextPayloads([text], {
      blackout: false,
      masterOpacity: 100,
      audioFrame: { bass: 0.0, mid: 0, high: 0, energy: 0, beat: 0 },
      transitionType: 'additive',
    });
    expect(textSilent).toHaveLength(1);
    expect(textSilent[0].blendMode).toBe('add');
    // signal <= 0.0001 leaves base opacity unmodulated
    expect(textSilent[0].spec.opacity).toBeCloseTo(0.25, 4);

    const textModulated = buildNativeTextPayloads([text], {
      blackout: false,
      masterOpacity: 100,
      audioFrame: { bass: 0.2, mid: 0, high: 0, energy: 0, beat: 0 },
      transitionType: 'additive',
    });
    expect(textModulated).toHaveLength(1);
    // base = 0.25, factor = 1 - 0.5 * (1 - 0.2) = 0.6 => 0.15
    expect(textModulated[0].spec.opacity).toBeCloseTo(0.15, 4);
  });
});

describe('Native Windows parity and stability source invariants', () => {
  it('wires native flash overlay, tight rounded text cards, sender sanitization, EOS replay, speed sync, and AVI depth guard', () => {
    const d3d11 = readFileSync(resolve(process.cwd(), 'src-tauri/src/native_engine/d3d11_backend.rs'), 'utf8');
    expect(d3d11).toContain('SetFlash(bool)');
    expect(d3d11).toContain('opacity: 0.92');
    expect(d3d11).toContain('clk.set_speed(speed);');
    expect(d3d11).not.toContain('self.text_cache = None;\n                    return Ok(());');
    expect(d3d11).toMatch(/close_requested\.swap\(false, Ordering::AcqRel\)[\s\S]{0,240}visualizer_layers\.clear\(\);[\s\S]{0,80}text_layers\.clear\(\);/);

    const libRs = readFileSync(resolve(process.cwd(), 'src-tauri/src/lib.rs'), 'utf8');
    expect(libRs).toContain('fn native_renderer_set_flash');
    expect(libRs).toContain('native_renderer_set_flash,');

    const dwrite = readFileSync(resolve(process.cwd(), 'src-tauri/src/native_engine/text_overlay_dwrite.rs'), 'utf8');
    expect(dwrite).toContain('pub fn compute_text_box_rect');
    expect(dwrite).toContain('FillRoundedRectangle');
    expect(dwrite).not.toContain('let box_w = w * 0.92;');

    const videoIo = readFileSync(resolve(process.cwd(), 'src-tauri/src/native_engine/video_io.rs'), 'utf8');
    expect(videoIo).toContain('self.sender_name == sanitize_sender_name(sender_name, "VJexa Output")');

    const decoder = readFileSync(resolve(process.cwd(), 'src-tauri/src/native_engine/decoder.rs'), 'utf8');
    expect(decoder).toContain('s.state == DecoderState::EndOfStream');
    expect(decoder).toContain('let epoch = clock.seek_to(0);');
    expect(decoder).toContain('frames.retain_epoch(epoch);');

    const hap = readFileSync(resolve(process.cwd(), 'src-tauri/src/native_engine/hap_decoder.rs'), 'utf8');
    expect(hap).toContain('const MAX_AVI_LIST_DEPTH: u32 = 16;');

    const pool = readFileSync(resolve(process.cwd(), 'src-tauri/src/native_engine/layer_pool.rs'), 'utf8');
    expect(pool).toContain('start_ms: meta.start_ms');
    expect(pool).toContain('DecoderCommand::SetSpeed');

    const vizNative = readFileSync(resolve(process.cwd(), 'src-tauri/src/native_engine/visualizer_native.rs'), 'utf8');
    expect(vizNative).toMatch(/CORNERS\[4\]\s*=\s*\{\s*float2\(-1\.0,\s*1\.0\),\s*float2\(\s*1\.0,\s*1\.0\),\s*float2\(-1\.0,\s*-1\.0\),\s*float2\(\s*1\.0,\s*-1\.0\)/);
    expect(d3d11).toContain('D3D11_CULL_NONE');
    expect(d3d11).toContain('rasterizer_cull_none');

    const engineSrc = readFileSync(resolve(process.cwd(), 'src/engine/PlaybackEngine.ts'), 'utf8');
    expect(engineSrc).toMatch(/private sampleAudioViz[\s\S]{0,420}this\.externalVisualizerFrames\.get\(layer\.id\)/);

    expect(d3d11).toContain('use_multi_layer = !bindings.is_empty();');
    const cullNoneBindings = d3d11.match(/RSSetState\(Some\(&self\.rasterizer_cull_none\)\)/g) ?? [];
    expect(cullNoneBindings.length).toBeGreaterThanOrEqual(4);
    expect(d3d11).toContain('b.hw_mf_requested && b.playing');
    expect(d3d11).toMatch(/PresenterCommand::SetFrameSource\(src\)[\s\S]{0,900}p\.has_frame = false;/);

    const modRs = readFileSync(resolve(process.cwd(), 'src-tauri/src/native_engine/mod.rs'), 'utf8');
    expect(modRs).toContain('PresenterCommand::SetFrameSource(None)');

    const appTsx = readFileSync(resolve(process.cwd(), 'src/App.tsx'), 'utf8');
    expect(appTsx).toContain('if (!poolStatus)');
    expect(appTsx).toContain('d3d11MultiLayerSigRef.current === sig');
    expect(appTsx).toContain('d3d11TextSigRef.current === sig');
    expect(appTsx).toContain('hasNonNativeD3d11VideoLayer');
    expect(appTsx).toContain('isNativeD3d11VideoLayer');

    const imgOut = readFileSync(resolve(process.cwd(), 'src/lib/imageOutput.ts'), 'utf8');
    expect(imgOut).toContain('export function isNativeD3d11VideoLayer');
    expect(imgOut).toContain('export function hasNonNativeD3d11VideoLayer');

    const remoteOut = readFileSync(resolve(process.cwd(), 'src/components/RemoteOutputWindow.tsx'), 'utf8');
    expect(remoteOut).toContain("useState<'webgl' | 'canvas2d'>('canvas2d')");
    expect(remoteOut).toContain("style={{ display: visibleBackend === 'canvas2d' ? 'block' : 'none' }}");
    expect(remoteOut).toContain("style={{ display: visibleBackend === 'webgl' ? 'block' : 'none' }}");

    const d3d11Renderer = readFileSync(resolve(process.cwd(), 'src-tauri/src/native_engine/d3d11_renderer.rs'), 'utf8');
    expect(d3d11Renderer).toContain('float  screen_x : TEXCOORD1;');
    expect(d3d11Renderer).toContain('o.screen_x = final_ndc.x * 0.5 + 0.5;');
    expect(d3d11Renderer).toContain('screen_x > wipe_x');
    expect(d3d11).toContain('screen_x > wipe_x');
    expect(hap).toContain('screen_x > wipe_x');

    const cargoToml = readFileSync(resolve(process.cwd(), 'src-tauri/Cargo.toml'), 'utf8');
    expect(cargoToml).toMatch(/default\s*=\s*\[[^\]]*"d3d11va-mf"/);

    const appxManifest = readFileSync(resolve(process.cwd(), 'src-tauri/msix/AppxManifest.xml'), 'utf8');
    expect(appxManifest).toContain('Name="privateNetworkClientServer"');
    expect(appxManifest).toContain('Name="internetClientServer"');

    const remoteSrv = readFileSync(resolve(process.cwd(), 'src-tauri/src/remote_server.rs'), 'utf8');
    expect(remoteSrv).toContain('req_path == "/ping"');
    expect(remoteSrv).toContain('detect_windows_ipconfig_ipv4s');

    const mobileStudio = readFileSync(resolve(process.cwd(), 'src/components/MobileStudio.tsx'), 'utf8');
    expect(mobileStudio).toContain('runReachabilityHint');
    expect(mobileStudio).toContain('/ping');
    expect(appTsx).toContain('engine.renderWithWebGL(previewGl, 480, 270');
  });
});
