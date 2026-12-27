import type { PreviewMirrorFramePayload } from './tauriBridge';

/** Maximum time without a newer mirror frame while motion is active before falling back. */
export const MIRROR_STALE_MS = 500;

export interface PreviewMirrorState {
  enabled: boolean;
  lastSeq: number;
  lastFrameAtMs: number;
  enabledAtMs: number;
  hasFrame: boolean;
  healthy: boolean;
}

export function createPreviewMirrorState(): PreviewMirrorState {
  return {
    enabled: false,
    lastSeq: 0,
    lastFrameAtMs: 0,
    enabledAtMs: 0,
    hasFrame: false,
    healthy: false,
  };
}

/**
 * Transitions the mirror state when the opt-in mirror toggle turns on or off.
 * Turning off resets sequence/health immediately so fallback renders on the next frame.
 */
export function setMirrorEnabled(
  state: PreviewMirrorState,
  enabled: boolean,
  nowMs: number
): PreviewMirrorState {
  if (state.enabled === enabled) return state;
  if (!enabled) {
    return createPreviewMirrorState();
  }
  return {
    enabled: true,
    lastSeq: 0,
    lastFrameAtMs: 0,
    enabledAtMs: nowMs,
    hasFrame: false,
    healthy: false,
  };
}

/**
 * Deduplicates incoming mirror frames strictly by monotonic `seq`.
 * Returns `{ accepted: false }` for `null`, malformed, or unchanged/older frames.
 */
export function acceptMirrorFrame(
  state: PreviewMirrorState,
  frame: PreviewMirrorFramePayload | null | undefined,
  nowMs: number
): { state: PreviewMirrorState; accepted: boolean } {
  if (!state.enabled || !frame) {
    return { state, accepted: false };
  }
  if (
    !Number.isFinite(frame.seq) ||
    frame.seq <= state.lastSeq ||
    typeof frame.data_url !== 'string' ||
    frame.data_url.length === 0
  ) {
    return { state, accepted: false };
  }
  return {
    accepted: true,
    state: {
      ...state,
      lastSeq: frame.seq,
      lastFrameAtMs: nowMs,
      hasFrame: true,
      healthy: true,
    },
  };
}

/**
 * Evaluates whether the Preview Monitor should display mirrored D3D11 frames or fall back
 * locally to WebGL/Canvas2D.
 *
 * - Before the first frame arrives: stays on local preview until a frame arrives (avoids black flash).
 * - While motion is active (`hasActiveMotion = true`): auto-falls back if stale for > `MIRROR_STALE_MS`.
 * - While paused/static (`hasActiveMotion = false`): retains the last valid mirrored frame with zero
 *   redundant IPC traffic until D3D11 emits a newer `seq` or the mirror is disabled/closed.
 */
export function evaluateMirrorHealth(
  state: PreviewMirrorState,
  nowMs: number,
  hasActiveMotion: boolean,
  staleMs: number = MIRROR_STALE_MS
): { state: PreviewMirrorState; useMirror: boolean } {
  if (!state.enabled || !state.hasFrame) {
    return {
      state: state.healthy ? { ...state, healthy: false } : state,
      useMirror: false,
    };
  }
  const ageMs = nowMs - state.lastFrameAtMs;
  const isStale = hasActiveMotion && ageMs > staleMs;
  const healthy = !isStale;
  return {
    state: state.healthy === healthy ? state : { ...state, healthy },
    useMirror: healthy,
  };
}

/**
 * Marks the mirror temporarily unhealthy when an accepted data URL fails to decode
 * in `<img>` so the Preview Monitor immediately falls back to local compositing
 * instead of remaining frozen on a blank or stale frame.
 */
export function markMirrorDecodeError(state: PreviewMirrorState): PreviewMirrorState {
  if (!state.hasFrame && !state.healthy) return state;
  return {
    ...state,
    hasFrame: false,
    healthy: false,
  };
}

