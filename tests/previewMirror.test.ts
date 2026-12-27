import { describe, expect, it } from 'vitest';
import {
  acceptMirrorFrame,
  createPreviewMirrorState,
  evaluateMirrorHealth,
  MIRROR_STALE_MS,
  setMirrorEnabled,
} from '../src/lib/previewMirror';
import type { PreviewMirrorFramePayload } from '../src/lib/tauriBridge';

const makeFrame = (seq: number, dataUrl = `data:image/jpeg;base64,f${seq}`): PreviewMirrorFramePayload => ({
  seq,
  width: 640,
  height: 360,
  format: 'jpeg',
  data_url: dataUrl,
});

describe('previewMirror state machine', () => {
  it('stays on local preview until a valid first frame arrives, then activates mirror', () => {
    let state = createPreviewMirrorState();
    expect(evaluateMirrorHealth(state, 1000, true).useMirror).toBe(false);

    state = setMirrorEnabled(state, true, 1000);
    expect(evaluateMirrorHealth(state, 1000, true).useMirror).toBe(false);

    const first = acceptMirrorFrame(state, makeFrame(1), 1040);
    expect(first.accepted).toBe(true);
    state = first.state;

    const health = evaluateMirrorHealth(state, 1100, true);
    expect(health.useMirror).toBe(true);
    expect(health.state.healthy).toBe(true);
  });

  it('deduplicates unchanged/older seq and safely ignores null or malformed frames', () => {
    let state = setMirrorEnabled(createPreviewMirrorState(), true, 1000);
    expect(acceptMirrorFrame(state, null, 1010).accepted).toBe(false);
    expect(acceptMirrorFrame(state, undefined, 1010).accepted).toBe(false);
    expect(acceptMirrorFrame(state, makeFrame(1, ''), 1010).accepted).toBe(false);
    expect(acceptMirrorFrame(state, makeFrame(Number.NaN), 1010).accepted).toBe(false);

    const accepted1 = acceptMirrorFrame(state, makeFrame(5), 1050);
    expect(accepted1.accepted).toBe(true);
    state = accepted1.state;

    // Duplicate and older sequences must be rejected without refreshing lastFrameAtMs.
    const dup = acceptMirrorFrame(state, makeFrame(5), 1400);
    expect(dup.accepted).toBe(false);
    expect(dup.state.lastFrameAtMs).toBe(1050);

    const older = acceptMirrorFrame(state, makeFrame(3), 1450);
    expect(older.accepted).toBe(false);
    expect(older.state.lastFrameAtMs).toBe(1050);

    const newer = acceptMirrorFrame(state, makeFrame(6), 1480);
    expect(newer.accepted).toBe(true);
    expect(newer.state.lastSeq).toBe(6);
    expect(newer.state.lastFrameAtMs).toBe(1480);
  });

  it('auto-falls back when stale during active motion, recovers on fresh frame, and holds on static scene', () => {
    let state = setMirrorEnabled(createPreviewMirrorState(), true, 0);
    state = acceptMirrorFrame(state, makeFrame(1), 1000).state;

    // Static/paused scene retains last mirrored frame indefinitely without redundant IPC.
    const staticCheck = evaluateMirrorHealth(state, 1000 + MIRROR_STALE_MS * 4, false);
    expect(staticCheck.useMirror).toBe(true);
    expect(staticCheck.state.healthy).toBe(true);

    // Active motion past MIRROR_STALE_MS drops back to local WebGL/Canvas2D.
    const staleCheck = evaluateMirrorHealth(state, 1000 + MIRROR_STALE_MS + 1, true);
    expect(staleCheck.useMirror).toBe(false);
    expect(staleCheck.state.healthy).toBe(false);
    state = staleCheck.state;

    // Recovery happens automatically when a newer frame arrives.
    const recovered = acceptMirrorFrame(state, makeFrame(2), 1600);
    expect(recovered.accepted).toBe(true);
    const recoveredHealth = evaluateMirrorHealth(recovered.state, 1650, true);
    expect(recoveredHealth.useMirror).toBe(true);
    expect(recoveredHealth.state.healthy).toBe(true);

    // Disabling (output close / fallback) immediately resets state to inactive.
    const closed = setMirrorEnabled(recoveredHealth.state, false, 1700);
    expect(closed.enabled).toBe(false);
    expect(closed.hasFrame).toBe(false);
    expect(closed.healthy).toBe(false);
    expect(closed.lastSeq).toBe(0);
    expect(evaluateMirrorHealth(closed, 1700, false).useMirror).toBe(false);
  });
});
