import type { LayerState } from '../types';

export interface NativeAudioSyncState {
  /** Layer ID currently confirmed active on the native WASAPI backend. */
  activeLayerId: string | null;
  /** Disk path currently open on the native WASAPI backend. */
  activePath: string | null;
  /** Last seek sequence sent to the native backend for the active layer. */
  lastSeekSeq: number;
  /** Last playing state pushed. */
  lastPlaying: boolean | null;
  /** Last loop state pushed. */
  lastLoop: boolean | null;
  /** Last effective mix signature pushed. */
  lastMixSig: string;
  /** Tracks that failed on native WASAPI and should stay on WebView2 fallback until changed. */
  failedPathKey: string | null;
}

export interface NativeAudioControlCommand {
  playing: boolean;
  loopEnabled: boolean;
  seekMs: number | null;
  layerVolume: number;
  layerMute: boolean;
  masterVolume: number;
  masterMute: boolean;
  blackout: boolean;
  playbackSpeed?: number;
}

export interface NativeAudioSyncPlan {
  kind: 'noop' | 'open' | 'control' | 'stop';
  targetLayerId: string | null;
  targetPath: string | null;
  open?: {
    path: string;
    autoplay: boolean;
    loopEnabled: boolean;
    startMs: number;
    mix: NativeAudioControlCommand;
  };
  control?: NativeAudioControlCommand;
  /** Layer ID whose WebView2 `<audio>` element must be muted (null = unsuppress all). */
  suppressedWebviewLayerId: string | null;
}

export interface NativeAudioMixInputs {
  masterVolume: number;
  masterMute: boolean;
  blackout: boolean;
}

const SUPPORTED_NATIVE_AUDIO_EXTS = new Set([
  'mp3',
  'wav',
  'flac',
  'ogg',
  'm4a',
  'aac',
  'opus',
  'alac',
]);

// Containers whose embedded AAC/audio tracks are supported by Symphonia (`isomp4` + `aac`).
const SUPPORTED_NATIVE_VIDEO_AUDIO_EXTS = new Set(['mp4', 'm4v', 'mov']);

export function createNativeAudioSyncState(): NativeAudioSyncState {
  return {
    activeLayerId: null,
    activePath: null,
    lastSeekSeq: 0,
    lastPlaying: null,
    lastLoop: null,
    lastMixSig: '',
    failedPathKey: null,
  };
}

/**
 * Returns `true` only when `rawPath` is a local filesystem audio path supported by
 * the native Symphonia/WASAPI backend (never remote HTTP/blob/data/mic streams).
 */
export function isLocalNativeAudioPath(rawPath: string | null | undefined): boolean {
  if (typeof rawPath !== 'string') return false;
  const trimmed = rawPath.trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  if (
    lower.startsWith('http://') ||
    lower.startsWith('https://') ||
    lower.startsWith('blob:') ||
    lower.startsWith('data:') ||
    lower.startsWith('mic:') ||
    lower.startsWith('camera:') ||
    lower.startsWith('asset://')
  ) {
    return false;
  }
  const clean = trimmed.split('?')[0].split('#')[0];
  const dot = clean.lastIndexOf('.');
  if (dot < 0 || dot === clean.length - 1) return false;
  const ext = clean.slice(dot + 1).toLowerCase();
  return SUPPORTED_NATIVE_AUDIO_EXTS.has(ext);
}

/**
 * Returns `true` only when `rawPath` is a local MP4/MOV/M4V video file whose
 * embedded audio track can be probed/decoded by native Symphonia (`isomp4` + `aac`).
 */
export function isLocalNativeVideoAudioPath(rawPath: string | null | undefined): boolean {
  if (typeof rawPath !== 'string') return false;
  const trimmed = rawPath.trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  if (
    lower.startsWith('http://') ||
    lower.startsWith('https://') ||
    lower.startsWith('blob:') ||
    lower.startsWith('data:') ||
    lower.startsWith('mic:') ||
    lower.startsWith('camera:') ||
    lower.startsWith('asset://')
  ) {
    return false;
  }
  const clean = trimmed.split('?')[0].split('#')[0];
  const dot = clean.lastIndexOf('.');
  if (dot < 0 || dot === clean.length - 1) return false;
  const ext = clean.slice(dot + 1).toLowerCase();
  return SUPPORTED_NATIVE_VIDEO_AUDIO_EXTS.has(ext);
}

/**
 * Watertight anti-silence guard for suspending local WebView2 `<video>` decode while
 * the native D3D11 preview mirror is healthy. Only pause `<video>` when:
 * - it is paused, OR
 * - native WASAPI is confirmed playing its audio (`nativeAudioSuppressedLayerId === layer.id`), OR
 * - it is muted/silent by layer or master mix state.
 */
export function shouldSuspendMirroredVideoLayer(
  layer: Pick<LayerState, 'id' | 'enabled' | 'playing' | 'mute' | 'volume' | 'fadeFactor'>,
  mix: NativeAudioMixInputs,
  nativeAudioSuppressedLayerId: string | null
): boolean {
  if (!layer.enabled) return false;
  if (!layer.playing) return true;
  if (nativeAudioSuppressedLayerId === layer.id) return true;
  const fade = Number.isFinite(layer.fadeFactor) ? layer.fadeFactor : 1;
  return Boolean(
    layer.mute ||
      mix.masterMute ||
      mix.blackout ||
      layer.volume <= 0 ||
      fade <= 0 ||
      mix.masterVolume <= 0
  );
}

/**
 * Picks the single highest-priority local audio layer (or unmuted local video layer
 * when `includeVideoAudio` is `true`, e.g. while native Output Screen 2 is open)
 * to route through the native WASAPI engine.
 */
export function selectNativeAudioTrack(
  layers: ReadonlyArray<LayerState>,
  enabled: boolean,
  includeVideoAudio = false
): LayerState | null {
  if (!enabled) return null;
  let bestAudio: LayerState | null = null;
  let bestVideo: LayerState | null = null;
  for (const layer of layers) {
    if (!layer.enabled) continue;
    if (layer.mediaType === 'audio') {
      if (layer.visualizerConfig?.source === 'mic') continue;
      if (!isLocalNativeAudioPath(layer.path)) continue;
      if (
        !bestAudio ||
        (layer.playing && !bestAudio.playing) ||
        (layer.playing === bestAudio.playing &&
          (layer.zIndex > bestAudio.zIndex ||
            (layer.zIndex === bestAudio.zIndex && layer.id.localeCompare(bestAudio.id) < 0)))
      ) {
        bestAudio = layer;
      }
    } else if (includeVideoAudio && layer.mediaType === 'video') {
      if (layer.mute || layer.volume <= 0) continue;
      if (!isLocalNativeVideoAudioPath(layer.path)) continue;
      if (
        !bestVideo ||
        (layer.playing && !bestVideo.playing) ||
        (layer.playing === bestVideo.playing &&
          (layer.zIndex > bestVideo.zIndex ||
            (layer.zIndex === bestVideo.zIndex && layer.id.localeCompare(bestVideo.id) < 0)))
      ) {
        bestVideo = layer;
      }
    }
  }
  if (bestAudio && bestAudio.playing) return bestAudio;
  if (bestVideo && bestVideo.playing) return bestVideo;
  return bestAudio ?? bestVideo;
}

function clampPct(value: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(0, Math.min(100, value));
}

export function buildNativeAudioMixSignature(command: NativeAudioControlCommand): string {
  const parts = [
    command.playing ? 1 : 0,
    command.loopEnabled ? 1 : 0,
    Math.round(command.layerVolume * 10),
    command.layerMute ? 1 : 0,
    Math.round(command.masterVolume * 10),
    command.masterMute ? 1 : 0,
    command.blackout ? 1 : 0,
  ];
  const spd =
    typeof command.playbackSpeed === 'number' && Number.isFinite(command.playbackSpeed)
      ? Math.max(0.25, Math.min(4, command.playbackSpeed))
      : 1;
  // Preserve 7-part signature format at 1.0x speed for backward compatibility.
  if (Math.abs(spd - 1) > 0.001) {
    parts.push(Math.round(spd * 100));
  }
  return parts.join('|');
}

function buildMixPayload(
  layer: LayerState,
  mix: NativeAudioMixInputs,
  seekMs: number | null
): { command: NativeAudioControlCommand; sig: string } {
  // Match PlaybackEngine.computeEffectiveVolume math: layer volume scaled by fadeFactor.
  const fade = Number.isFinite(layer.fadeFactor) ? Math.max(0, Math.min(1, layer.fadeFactor)) : 1;
  const layerVolume = clampPct(layer.volume * fade, 100);
  const masterVolume = clampPct(mix.masterVolume, 100);
  const layerMute = Boolean(layer.mute || !layer.enabled);
  const masterMute = Boolean(mix.masterMute);
  const blackout = Boolean(mix.blackout);
  const playbackSpeed =
    typeof layer.speed === 'number' && Number.isFinite(layer.speed)
      ? Math.max(0.25, Math.min(4, layer.speed))
      : 1;
  const command: NativeAudioControlCommand = {
    playing: Boolean(layer.playing),
    loopEnabled: Boolean(layer.loop),
    seekMs,
    layerVolume,
    layerMute,
    masterVolume,
    masterMute,
    blackout,
    playbackSpeed,
  };
  return { command, sig: buildNativeAudioMixSignature(command) };
}

export interface PlanNativeAudioSyncOptions {
  /** Include unmuted local MP4/MOV/M4V video layers (enabled while Screen 2 D3D11 output is open). */
  includeVideoAudio?: boolean;
}

/**
 * Computes the next native WASAPI action and anti-double-playback suppression target.
 *
 * Critical invariant: `suppressedWebviewLayerId` is non-null ONLY when the native
 * backend is already confirmed open (`state.activeLayerId === target.id && state.activePath === target.path`).
 * On initial `open` or any fallback/error, `<audio>` / `<video>` stays unsuppressed until native open succeeds.
 */
export function planNativeAudioSync(
  state: NativeAudioSyncState,
  layers: ReadonlyArray<LayerState>,
  mix: NativeAudioMixInputs,
  enabled: boolean,
  getSeekSeq?: (layerId: string) => number,
  options?: PlanNativeAudioSyncOptions
): NativeAudioSyncPlan {
  const target = selectNativeAudioTrack(layers, enabled, Boolean(options?.includeVideoAudio));
  if (!target) {
    if (state.activeLayerId !== null || state.activePath !== null) {
      return {
        kind: 'stop',
        targetLayerId: null,
        targetPath: null,
        suppressedWebviewLayerId: null,
      };
    }
    return {
      kind: 'noop',
      targetLayerId: null,
      targetPath: null,
      suppressedWebviewLayerId: null,
    };
  }

  const pathKey = `${target.id}::${target.path}`;
  if (state.failedPathKey === pathKey) {
    // Stay transparently on WebView2 fallback until the track changes.
    if (state.activeLayerId !== null || state.activePath !== null) {
      return {
        kind: 'stop',
        targetLayerId: null,
        targetPath: null,
        suppressedWebviewLayerId: null,
      };
    }
    return {
      kind: 'noop',
      targetLayerId: target.id,
      targetPath: target.path,
      suppressedWebviewLayerId: null,
    };
  }

  const isSameActive =
    state.activeLayerId === target.id && state.activePath === target.path;

  if (!isSameActive) {
    // Only open once playback is requested (or if replacing an already-active native track).
    if (!target.playing && state.activeLayerId === null) {
      return {
        kind: 'noop',
        targetLayerId: target.id,
        targetPath: target.path,
        suppressedWebviewLayerId: null,
      };
    }
    const { command } = buildMixPayload(target, mix, null);
    return {
      kind: 'open',
      targetLayerId: target.id,
      targetPath: target.path,
      open: {
        path: target.path,
        autoplay: Boolean(target.playing),
        loopEnabled: Boolean(target.loop),
        startMs: Number.isFinite(target.positionMs) ? Math.max(0, Math.round(target.positionMs)) : 0,
        mix: command,
      },
      // Do NOT mute WebView2 until nativeAudioOpen resolves healthy!
      suppressedWebviewLayerId: null,
    };
  }

  const currentSeekSeq = getSeekSeq ? getSeekSeq(target.id) : state.lastSeekSeq;
  const seekTriggered = currentSeekSeq !== state.lastSeekSeq;
  const seekMs = seekTriggered
    ? Math.max(0, Math.round(Number.isFinite(target.positionMs) ? target.positionMs : 0))
    : null;
  const { command, sig } = buildMixPayload(target, mix, seekMs);

  if (
    !seekTriggered &&
    sig === state.lastMixSig &&
    state.lastPlaying === command.playing &&
    state.lastLoop === command.loopEnabled
  ) {
    return {
      kind: 'noop',
      targetLayerId: target.id,
      targetPath: target.path,
      suppressedWebviewLayerId: target.id,
    };
  }

  return {
    kind: 'control',
    targetLayerId: target.id,
    targetPath: target.path,
    control: command,
    suppressedWebviewLayerId: target.id,
  };
}

/** Ignore tiny sub-80ms A/V jitter to avoid needless audio clicks or video judder. */
export const AV_DRIFT_DEADBAND_MS = 80;
/** Only trigger a hard video/audio re-seek when sustained drift reaches >= 300ms. */
export const AV_DRIFT_HARD_SEEK_MS = 300;
/** Drift must persist across polling samples for at least 500ms before hard re-syncing. */
export const AV_DRIFT_SUSTAINED_MS = 500;
/** Cooldown after any hard re-seek so playback never ping-pongs. */
export const AV_DRIFT_COOLDOWN_MS = 2000;

export interface AvDriftState {
  layerId: string | null;
  highDriftSinceMs: number | null;
  lastHardSeekAtMs: number;
}

export interface AvDriftInputs {
  layerId: string;
  audioPosMs: number;
  videoPosMs: number;
  playing: boolean;
  durationMs: number;
  loopEnabled: boolean;
  speed?: number;
}

export interface AvDriftDecision {
  action: 'none' | 'sync_layer_pos' | 'hard_seek_video';
  /** Shortest wrap-aware delta: `audioPosMs - videoPosMs` (positive = audio ahead of video). */
  driftMs: number;
  targetPosMs: number;
  nextState: AvDriftState;
}

export function createAvDriftState(): AvDriftState {
  return {
    layerId: null,
    highDriftSinceMs: null,
    lastHardSeekAtMs: -AV_DRIFT_COOLDOWN_MS,
  };
}

/**
 * Computes shortest signed drift `audioPosMs - videoPosMs`, wrapping cleanly across
 * loop boundaries so `audio=50ms, video=9950ms` on a `10000ms` loop reports `+100ms`
 * instead of `-9900ms`.
 */
export function computeWrapAwareDriftMs(
  audioPosMs: number,
  videoPosMs: number,
  durationMs: number,
  loopEnabled: boolean
): number {
  const safeAudio = Number.isFinite(audioPosMs) ? Math.max(0, audioPosMs) : 0;
  const safeVideo = Number.isFinite(videoPosMs) ? Math.max(0, videoPosMs) : 0;
  let delta = safeAudio - safeVideo;
  if (loopEnabled && Number.isFinite(durationMs) && durationMs > 0) {
    const half = durationMs / 2;
    if (delta > half) {
      delta -= durationMs;
    } else if (delta < -half) {
      delta += durationMs;
    }
  }
  return Math.round(delta);
}

/**
 * Evaluates native WASAPI audio (master clock) against the mirrored video layer clock
 * with dead-band, sustained-drift hysteresis, and cooldown to guarantee smooth lip-sync
 * without ping-ponging or audio clicks.
 */
export function evaluateAvDriftSync(
  prev: AvDriftState,
  input: AvDriftInputs,
  nowMs: number
): AvDriftDecision {
  const baseState: AvDriftState =
    prev.layerId === input.layerId
      ? prev
      : {
          layerId: input.layerId,
          highDriftSinceMs: null,
          lastHardSeekAtMs: -AV_DRIFT_COOLDOWN_MS,
        };

  const targetPosMs = Number.isFinite(input.audioPosMs)
    ? Math.max(0, Math.round(input.audioPosMs))
    : 0;

  if (!input.playing) {
    return {
      action: 'none',
      driftMs: 0,
      targetPosMs,
      nextState: {
        ...baseState,
        highDriftSinceMs: null,
      },
    };
  }

  const driftMs = computeWrapAwareDriftMs(
    input.audioPosMs,
    input.videoPosMs,
    input.durationMs,
    input.loopEnabled
  );
  const absDrift = Math.abs(driftMs);

  // Within dead-band: keep layer position aligned smoothly without seeking.
  if (absDrift < AV_DRIFT_DEADBAND_MS) {
    return {
      action: 'none',
      driftMs,
      targetPosMs,
      nextState: {
        ...baseState,
        highDriftSinceMs: null,
      },
    };
  }

  // Moderate drift (>= 80ms and < 300ms): adopt authoritative audio clock smoothly (no seek).
  if (absDrift < AV_DRIFT_HARD_SEEK_MS) {
    return {
      action: 'sync_layer_pos',
      driftMs,
      targetPosMs,
      nextState: {
        ...baseState,
        highDriftSinceMs: null,
      },
    };
  }

  // Large drift (>= 300ms): require sustained duration AND respect cooldown before hard seek.
  const highSince = baseState.highDriftSinceMs ?? nowMs;
  const sustainedMs = nowMs - highSince;
  const sinceLastSeekMs = nowMs - baseState.lastHardSeekAtMs;
  const safeSpeed =
    typeof input.speed === 'number' && Number.isFinite(input.speed)
      ? Math.max(0.25, Math.min(4, input.speed))
      : 1;
  // Scale effective threshold slightly for high speeds where poll intervals cover more media time.
  const effectiveHardSeekMs = Math.round(AV_DRIFT_HARD_SEEK_MS * Math.max(1, safeSpeed * 0.75));

  if (
    absDrift >= effectiveHardSeekMs &&
    sustainedMs >= AV_DRIFT_SUSTAINED_MS &&
    sinceLastSeekMs >= AV_DRIFT_COOLDOWN_MS
  ) {
    return {
      action: 'hard_seek_video',
      driftMs,
      targetPosMs,
      nextState: {
        layerId: input.layerId,
        highDriftSinceMs: null,
        lastHardSeekAtMs: nowMs,
      },
    };
  }

  return {
    action: 'sync_layer_pos',
    driftMs,
    targetPosMs,
    nextState: {
      ...baseState,
      highDriftSinceMs: highSince,
    },
  };
}

