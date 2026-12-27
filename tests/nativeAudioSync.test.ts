import { describe, expect, it } from 'vitest';
import type { LayerState } from '../src/types';
import {
  AV_DRIFT_COOLDOWN_MS,
  AV_DRIFT_SUSTAINED_MS,
  buildNativeAudioMixSignature,
  computeWrapAwareDriftMs,
  createAvDriftState,
  createNativeAudioSyncState,
  evaluateAvDriftSync,
  isLocalNativeAudioPath,
  isLocalNativeVideoAudioPath,
  planNativeAudioSync,
  selectNativeAudioTrack,
  shouldSuspendMirroredVideoLayer,
} from '../src/lib/nativeAudioSync';

function makeAudioLayer(overrides: Partial<LayerState> = {}): LayerState {
  return {
    id: 'aud-1',
    name: 'Track 1',
    path: 'C:\\Music\\set.mp3',
    sourceUrl: 'asset://localhost/C:/Music/set.mp3',
    mediaType: 'audio',
    enabled: true,
    playing: true,
    loop: true,
    speed: 1,
    opacity: 100,
    fadeFactor: 1,
    zIndex: 1,
    blendMode: 'normal',
    volume: 80,
    mute: false,
    positionMs: 1200,
    durationMs: 180000,
    effects: {
      brightness: 100,
      contrast: 100,
      saturation: 100,
      hue: 0,
      hueShiftDeg: 0,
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

describe('native WASAPI audio routing & anti-double-playback guard', () => {
  it('accepts only local supported audio paths and rejects remote/blob/mic/asset URLs', () => {
    expect(isLocalNativeAudioPath('C:\\Music\\loop.wav')).toBe(true);
    expect(isLocalNativeAudioPath('/home/vj/track.flac')).toBe(true);
    expect(isLocalNativeAudioPath('D:/Audio/live.m4a')).toBe(true);
    expect(isLocalNativeAudioPath('https://cdn.example.com/song.mp3')).toBe(false);
    expect(isLocalNativeAudioPath('blob:http://localhost/123')).toBe(false);
    expect(isLocalNativeAudioPath('data:audio/mp3;base64,AAA')).toBe(false);
    expect(isLocalNativeAudioPath('mic:default')).toBe(false);
    expect(isLocalNativeAudioPath('C:\\Video\\clip.mp4')).toBe(false);
  });

  it('ignores mic visualizers, disabled layers, and remote streams when selecting target track', () => {
    const micLayer = makeAudioLayer({
      id: 'mic',
      path: 'mic:default',
      visualizerConfig: {
        mode: 'bars',
        source: 'mic',
        color: '#fff',
        accentColor: '#00f',
        barCount: 32,
        sensitivity: 1,
        smoothing: 0.7,
        thickness: 2,
        glow: 0.4,
      },
    });
    const remoteLayer = makeAudioLayer({ id: 'remote', path: 'https://example.com/stream.mp3' });
    const disabledLayer = makeAudioLayer({ id: 'off', enabled: false });
    const localLayer = makeAudioLayer({ id: 'local' });

    expect(selectNativeAudioTrack([micLayer, remoteLayer, disabledLayer], true)).toBeNull();
    expect(selectNativeAudioTrack([micLayer, remoteLayer, localLayer], true)?.id).toBe('local');
    expect(selectNativeAudioTrack([localLayer], false)).toBeNull();
  });

  it('does NOT suppress WebView2 <audio> during open; suppresses only after confirmed active', () => {
    const layer = makeAudioLayer();
    const mix = { masterVolume: 90, masterMute: false, blackout: false };
    const initial = createNativeAudioSyncState();

    // First request is `open`, and WebView2 MUST remain unsuppressed until open resolves healthy.
    const openPlan = planNativeAudioSync(initial, [layer], mix, true);
    expect(openPlan.kind).toBe('open');
    expect(openPlan.open?.path).toBe(layer.path);
    expect(openPlan.open?.autoplay).toBe(true);
    expect(openPlan.open?.startMs).toBe(1200);
    expect(openPlan.suppressedWebviewLayerId).toBeNull();

    // Once confirmed active, anti-double-playback mutes ONLY that layer's <audio> element.
    const activeState = {
      ...initial,
      activeLayerId: layer.id,
      activePath: layer.path,
      lastSeekSeq: 0,
      lastPlaying: true,
      lastLoop: true,
      lastMixSig: '1|1|800|0|900|0|0',
    };
    const idlePlan = planNativeAudioSync(activeState, [layer], mix, true);
    expect(idlePlan.kind).toBe('noop');
    expect(idlePlan.suppressedWebviewLayerId).toBe(layer.id);

    // Master mute / blackout / fadeFactor updates push control while keeping suppression on.
    const mixPlan = planNativeAudioSync(
      activeState,
      [{ ...layer, fadeFactor: 0.5 }],
      { masterVolume: 75, masterMute: true, blackout: true },
      true
    );
    expect(mixPlan.kind).toBe('control');
    expect(mixPlan.control?.layerVolume).toBeCloseTo(40, 4);
    expect(mixPlan.control?.masterVolume).toBe(75);
    expect(mixPlan.control?.masterMute).toBe(true);
    expect(mixPlan.control?.blackout).toBe(true);
    expect(mixPlan.suppressedWebviewLayerId).toBe(layer.id);

    // Seek sequence increment forwards exact seekMs.
    const seekPlan = planNativeAudioSync(
      activeState,
      [{ ...layer, positionMs: 42000 }],
      mix,
      true,
      () => 1
    );
    expect(seekPlan.kind).toBe('control');
    expect(seekPlan.control?.seekMs).toBe(42000);
  });

  it('stops native audio and unsuppresses WebView2 on track removal, engine toggle, or failure latch', () => {
    const layer = makeAudioLayer();
    const activeState = {
      ...createNativeAudioSyncState(),
      activeLayerId: layer.id,
      activePath: layer.path,
      lastPlaying: true,
      lastLoop: true,
      lastMixSig: '1|1|800|0|1000|0|0',
    };
    const mix = { masterVolume: 100, masterMute: false, blackout: false };

    const stopOnRemove = planNativeAudioSync(activeState, [], mix, true);
    expect(stopOnRemove.kind).toBe('stop');
    expect(stopOnRemove.suppressedWebviewLayerId).toBeNull();

    const stopOnEngineToggle = planNativeAudioSync(activeState, [layer], mix, false);
    expect(stopOnEngineToggle.kind).toBe('stop');
    expect(stopOnEngineToggle.suppressedWebviewLayerId).toBeNull();

    const failedState = {
      ...createNativeAudioSyncState(),
      failedPathKey: `${layer.id}::${layer.path}`,
    };
    const fallbackPlan = planNativeAudioSync(failedState, [layer], mix, true);
    expect(fallbackPlan.kind).toBe('noop');
    expect(fallbackPlan.suppressedWebviewLayerId).toBeNull();
  });

  it('routes unmuted local MP4/MOV/M4V video audio when Screen 2 is open and stops cleanly on close', () => {
    expect(isLocalNativeVideoAudioPath('C:\\Video\\clip.mp4')).toBe(true);
    expect(isLocalNativeVideoAudioPath('D:/Show/intro.mov')).toBe(true);
    expect(isLocalNativeVideoAudioPath('/clips/loop.m4v')).toBe(true);
    expect(isLocalNativeVideoAudioPath('https://cdn.example.com/v.mp4')).toBe(false);
    expect(isLocalNativeVideoAudioPath('C:\\Video\\clip.mkv')).toBe(false);

    const videoLayer = makeAudioLayer({
      id: 'vid-1',
      name: 'Main Video',
      path: 'C:\\Video\\clip.mp4',
      sourceUrl: 'asset://localhost/C:/Video/clip.mp4',
      mediaType: 'video',
      mute: false,
      volume: 85,
      playing: true,
    });
    const mutedVideo = makeAudioLayer({
      id: 'vid-muted',
      path: 'C:\\Video\\bg.mp4',
      mediaType: 'video',
      mute: true,
      zIndex: 10,
      playing: true,
    });
    const mix = { masterVolume: 100, masterMute: false, blackout: false };

    // Disabled when Screen 2 is closed (includeVideoAudio = false).
    expect(selectNativeAudioTrack([videoLayer, mutedVideo], true, false)).toBeNull();
    // Enabled when Screen 2 is open; muted background video must NOT steal the slot.
    expect(selectNativeAudioTrack([videoLayer, mutedVideo], true, true)?.id).toBe('vid-1');

    const openPlan = planNativeAudioSync(
      createNativeAudioSyncState(),
      [videoLayer],
      mix,
      true,
      undefined,
      { includeVideoAudio: true }
    );
    expect(openPlan.kind).toBe('open');
    expect(openPlan.open?.path).toBe(videoLayer.path);
    expect(openPlan.suppressedWebviewLayerId).toBeNull();

    // Closing Screen 2 stops native video audio cleanly (zero ghost audio).
    const activeVideoState = {
      ...createNativeAudioSyncState(),
      activeLayerId: videoLayer.id,
      activePath: videoLayer.path,
      lastPlaying: true,
      lastLoop: true,
      lastMixSig: '1|1|850|0|1000|0|0',
    };
    const closePlan = planNativeAudioSync(
      activeVideoState,
      [videoLayer],
      mix,
      true,
      undefined,
      { includeVideoAudio: false }
    );
    expect(closePlan.kind).toBe('stop');
    expect(closePlan.suppressedWebviewLayerId).toBeNull();
  });

  it('prevents suspending unmuted playing videos unless native WASAPI owns their audio', () => {
    const mix = { masterVolume: 100, masterMute: false, blackout: false };
    const playingUnmuted = makeAudioLayer({ id: 'v1', mediaType: 'video', playing: true, mute: false, volume: 80 });
    const paused = makeAudioLayer({ id: 'v2', mediaType: 'video', playing: false, mute: false, volume: 80 });
    const muted = makeAudioLayer({ id: 'v3', mediaType: 'video', playing: true, mute: true, volume: 80 });

    // Playing unmuted video without native confirmation MUST NOT be paused/suspended.
    expect(shouldSuspendMirroredVideoLayer(playingUnmuted, mix, null)).toBe(false);
    // Once native WASAPI confirms ownership, suspend to eliminate double decode & double audio.
    expect(shouldSuspendMirroredVideoLayer(playingUnmuted, mix, 'v1')).toBe(true);
    // Paused, layer-muted, master-muted, and blackout videos can safely suspend.
    expect(shouldSuspendMirroredVideoLayer(paused, mix, null)).toBe(true);
    expect(shouldSuspendMirroredVideoLayer(muted, mix, null)).toBe(true);
    expect(shouldSuspendMirroredVideoLayer(playingUnmuted, { ...mix, masterMute: true }, null)).toBe(true);
    expect(shouldSuspendMirroredVideoLayer(playingUnmuted, { ...mix, blackout: true }, null)).toBe(true);
  });

  it('keeps 7-part mix signature at 1.0x speed and appends speed when changed', () => {
    const base = {
      playing: true,
      loopEnabled: true,
      seekMs: null,
      layerVolume: 80,
      layerMute: false,
      masterVolume: 90,
      masterMute: false,
      blackout: false,
      playbackSpeed: 1,
    };
    expect(buildNativeAudioMixSignature(base)).toBe('1|1|800|0|900|0|0');
    expect(buildNativeAudioMixSignature({ ...base, playbackSpeed: 1.5 })).toBe('1|1|800|0|900|0|0|150');
  });

  it('computes shortest wrap-aware A/V drift across loop boundaries', () => {
    expect(computeWrapAwareDriftMs(50, 9950, 10000, true)).toBe(100);
    expect(computeWrapAwareDriftMs(9950, 50, 10000, true)).toBe(-100);
    // Without loop enabled, report linear difference directly.
    expect(computeWrapAwareDriftMs(50, 9950, 10000, false)).toBe(-9900);
  });

  it('enforces dead-band, sustained-drift hysteresis, and cooldown before hard video re-seek', () => {
    let st = createAvDriftState();

    // Small jitter inside dead-band -> no action.
    const small = evaluateAvDriftSync(
      st,
      { layerId: 'vid-1', audioPosMs: 5040, videoPosMs: 5000, playing: true, durationMs: 10000, loopEnabled: true },
      1000
    );
    expect(small.action).toBe('none');
    st = small.nextState;

    // Moderate drift (150ms) -> smooth audio clock follow, no hard seek.
    const moderate = evaluateAvDriftSync(
      st,
      { layerId: 'vid-1', audioPosMs: 5150, videoPosMs: 5000, playing: true, durationMs: 10000, loopEnabled: true },
      1250
    );
    expect(moderate.action).toBe('sync_layer_pos');
    st = moderate.nextState;

    // First large drift sample (450ms) starts sustained timer, does not seek immediately.
    const firstHigh = evaluateAvDriftSync(
      st,
      { layerId: 'vid-1', audioPosMs: 5450, videoPosMs: 5000, playing: true, durationMs: 10000, loopEnabled: true },
      2000
    );
    expect(firstHigh.action).toBe('sync_layer_pos');
    st = firstHigh.nextState;

    // Still sustained after AV_DRIFT_SUSTAINED_MS -> triggers hard_seek_video.
    const sustainedHigh = evaluateAvDriftSync(
      st,
      { layerId: 'vid-1', audioPosMs: 5450, videoPosMs: 5000, playing: true, durationMs: 10000, loopEnabled: true },
      2000 + AV_DRIFT_SUSTAINED_MS
    );
    expect(sustainedHigh.action).toBe('hard_seek_video');
    expect(sustainedHigh.targetPosMs).toBe(5450);
    st = sustainedHigh.nextState;

    // Immediate repeated large drift stays suppressed during cooldown.
    const coolingStart = evaluateAvDriftSync(
      st,
      { layerId: 'vid-1', audioPosMs: 6500, videoPosMs: 6000, playing: true, durationMs: 10000, loopEnabled: true },
      2000 + AV_DRIFT_SUSTAINED_MS + 100
    );
    expect(coolingStart.action).toBe('sync_layer_pos');
    const coolingWait = evaluateAvDriftSync(
      coolingStart.nextState,
      { layerId: 'vid-1', audioPosMs: 6500, videoPosMs: 6000, playing: true, durationMs: 10000, loopEnabled: true },
      2000 + AV_DRIFT_SUSTAINED_MS + AV_DRIFT_COOLDOWN_MS - 100
    );
    expect(coolingWait.action).toBe('sync_layer_pos');

    // After cooldown expires and drift remains sustained -> allows recovery seek again.
    const afterCooldown = evaluateAvDriftSync(
      coolingWait.nextState,
      { layerId: 'vid-1', audioPosMs: 6500, videoPosMs: 6000, playing: true, durationMs: 10000, loopEnabled: true },
      2000 + AV_DRIFT_SUSTAINED_MS + AV_DRIFT_COOLDOWN_MS + 100
    );
    expect(afterCooldown.action).toBe('hard_seek_video');
  });

  it('ignores drift when paused and scales hard-seek threshold cleanly at 2x speed', () => {
    const st = createAvDriftState();
    const paused = evaluateAvDriftSync(
      st,
      { layerId: 'vid-1', audioPosMs: 9000, videoPosMs: 1000, playing: false, durationMs: 10000, loopEnabled: true },
      1000
    );
    expect(paused.action).toBe('none');

    // At 2x speed effective hard-seek threshold is 450ms (300 * 1.5).
    const first = evaluateAvDriftSync(
      st,
      { layerId: 'vid-1', audioPosMs: 5350, videoPosMs: 5000, playing: true, durationMs: 10000, loopEnabled: true, speed: 2 },
      1000
    );
    const second = evaluateAvDriftSync(
      first.nextState,
      { layerId: 'vid-1', audioPosMs: 5350, videoPosMs: 5000, playing: true, durationMs: 10000, loopEnabled: true, speed: 2 },
      1000 + AV_DRIFT_SUSTAINED_MS
    );
    expect(second.action).toBe('sync_layer_pos');
  });
});
