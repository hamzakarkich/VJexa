import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_LAYER_EFFECTS,
  DEFAULT_OUTPUT_SETTINGS,
  DEFAULT_TEXT_CONFIG,
  DEFAULT_VISUALIZER_CONFIG,
  MAX_SESSION_BYTES,
  createDeck,
  loadAutosave,
  parseProjectJson,
  parseSessionJsonSafe,
  saveAutosave,
  serializeProject,
} from '../src/lib/media';
import { PlaybackEngine } from '../src/engine/PlaybackEngine';
import type { LayerState, MediaAsset } from '../src/types';

function readProjectFile(relPath: string): string {
  return readFileSync(resolve(process.cwd(), relPath), 'utf8');
}

beforeEach(() => {
  localStorage.clear();
});

describe('Automatic last-session serialization & safety', () => {
  it('round-trips decks, active deck/tab/layer/clip, effects, and master controls cleanly', () => {
    const deck1 = createDeck('Deck A');
    const deck2 = createDeck('Deck B');
    deck2.clips.push({
      id: 'clip-1',
      assetId: 'asset-1',
      path: 'C:\\Shows\\loop.mp4',
      name: 'Loop',
      folder: 'Shows',
      mediaType: 'video',
      extension: '.mp4',
      duration: '0:12',
      durationSec: 12,
      volume: 75,
      opacity: 90,
      blendMode: 'screen',
      loop: true,
      mute: false,
      speed: 1.25,
      effects: { ...DEFAULT_LAYER_EFFECTS, brightness: 130, blur: 4 },
    });

    const media: MediaAsset[] = [
      {
        id: 'asset-1',
        path: 'C:\\Shows\\loop.mp4',
        name: 'Loop',
        folder: 'Shows',
        mediaType: 'video',
        extension: '.mp4',
        duration: '0:12',
        durationSec: 12,
        available: true,
      },
    ];

    const layers: LayerState[] = [
      {
        id: 'layer-vid',
        name: 'Loop',
        clipId: 'clip-1',
        assetId: 'asset-1',
        path: 'C:\\Shows\\loop.mp4',
        mediaType: 'video',
        sourceUrl: 'asset://loop.mp4',
        zIndex: 1,
        enabled: true,
        playing: true,
        volume: 80,
        opacity: 85,
        blendMode: 'add',
        fadeFactor: 1,
        loop: true,
        mute: false,
        speed: 1.5,
        effects: { ...DEFAULT_LAYER_EFFECTS, contrast: 120 },
        positionMs: 4200,
        durationMs: 12000,
      },
      {
        id: 'layer-txt',
        name: 'Title',
        clipId: null,
        assetId: null,
        path: 'text://layer-txt',
        mediaType: 'text',
        sourceUrl: '',
        zIndex: 2,
        enabled: true,
        playing: false,
        volume: 0,
        opacity: 100,
        blendMode: 'normal',
        fadeFactor: 1,
        loop: false,
        mute: true,
        speed: 1,
        textConfig: { ...DEFAULT_TEXT_CONFIG, text: 'LIVE SHOW' },
        positionMs: 0,
        durationMs: 0,
      },
    ];

    const settings = {
      ...DEFAULT_OUTPUT_SETTINGS,
      outputMapping: {
        ...DEFAULT_OUTPUT_SETTINGS.outputMapping,
        enabled: true,
        softEdgeLeft: 0.2,
      },
    };

    const project = serializeProject(
      'Night Set.json',
      media,
      [deck1, deck2],
      layers,
      true,
      88,
      72,
      true,
      750,
      settings,
      {
        activeDeckId: deck2.id,
        selectedLayerId: 'layer-txt',
        selectedClipId: 'clip-1',
        selectedFolder: 'Shows',
        activeTab: 'video',
        transitionType: 'wipe',
        bpm: 128,
        audioReactOn: false,
        showLibrary: true,
        showInspector: false,
      }
    );

    const parsed = parseProjectJson(JSON.stringify(project));
    expect(parsed.decks).toHaveLength(2);
    expect(parsed.activeDeckId).toBe(deck2.id);
    expect(parsed.selectedLayerId).toBe('layer-txt');
    expect(parsed.selectedClipId).toBe('clip-1');
    expect(parsed.selectedFolder).toBe('Shows');
    expect(parsed.activeTab).toBe('video');
    expect(parsed.transitionType).toBe('wipe');
    expect(parsed.bpm).toBe(128);
    expect(parsed.showLibrary).toBe(true);
    expect(parsed.showInspector).toBe(false);
    expect(parsed.parallel).toBe(true);
    expect(parsed.masterOpacity).toBe(88);
    expect(parsed.masterVolume).toBe(72);
    expect(parsed.masterMute).toBe(true);
    expect(parsed.fadeMs).toBe(750);
    expect(parsed.settings.outputMapping.enabled).toBe(true);
    expect(parsed.layers[0].blendMode).toBe('add');
    expect(parsed.layers[0].effects?.contrast).toBe(120);
    expect(parsed.layers[1].textConfig?.text).toBe('LIVE SHOW');
  });

  it('rejects corrupted, invalid, and oversized session JSON gracefully without throwing', () => {
    expect(parseSessionJsonSafe('')).toEqual({ record: null });

    const corrupt = parseSessionJsonSafe('{{{broken');
    expect(corrupt.record).toBeNull();
    expect(corrupt.error).toContain('corrupted');

    const badShape = parseSessionJsonSafe(
      JSON.stringify({ savedAt: '', projectName: '', data: {} })
    );
    expect(badShape.record).toBeNull();
    expect(badShape.error).toBeTruthy();

    const oversized = parseSessionJsonSafe('x'.repeat(1024), 512);
    expect(oversized.record).toBeNull();
    expect(oversized.error).toContain('safety limit');
    expect(MAX_SESSION_BYTES).toBe(50 * 1024 * 1024);

    // localStorage helper also rejects oversized payloads cleanly
    localStorage.setItem('vjexa_autosave_v1', '{bad');
    expect(loadAutosave()).toBeNull();

    const saved = saveAutosave({
      savedAt: '2026-12-27T09:00:00.000Z',
      projectName: 'Set.json',
      projectPath: 'C:\\Shows\\Set.json',
      data: serializeProject(
        'Set.json',
        [],
        [createDeck('Main')],
        [],
        false,
        100,
        100,
        false,
        0,
        DEFAULT_OUTPUT_SETTINGS
      ),
    });
    expect(saved).toBe(true);
    expect(loadAutosave()?.projectPath).toBe('C:\\Shows\\Set.json');
  });

  it('restoreLayersPaused loads layers cleanly paused, skips camera/mic/missing media, and clears stale state', () => {
    const engine = new PlaybackEngine();
    engine.setNativeAudioSuppressedLayer('stale-audio-id');

    const media: MediaAsset[] = [
      {
        id: 'm-ok',
        path: 'C:\\ok.mp4',
        name: 'OK Video',
        folder: 'Shows',
        mediaType: 'video',
        extension: '.mp4',
        duration: '0:10',
        durationSec: 10,
        url: 'blob:ok',
        available: true,
      },
      {
        id: 'm-missing',
        path: 'C:\\missing.mp4',
        name: 'Missing Video',
        folder: 'Shows',
        mediaType: 'video',
        extension: '.mp4',
        duration: '0:10',
        durationSec: 10,
        available: false,
      },
    ];

    const restored = engine.restoreLayersPaused(
      [
        {
          id: 'l-ok',
          name: 'OK Video',
          clipId: null,
          path: 'C:\\ok.mp4',
          mediaType: 'video',
          zIndex: 1,
          enabled: true,
          volume: 90,
          opacity: 70,
          blendMode: 'screen',
          loop: true,
          mute: false,
          speed: 1.5,
          effects: { ...DEFAULT_LAYER_EFFECTS, saturation: 140 },
        },
        {
          id: 'l-missing',
          name: 'Missing Video',
          clipId: null,
          path: 'C:\\missing.mp4',
          mediaType: 'video',
          zIndex: 2,
          enabled: true,
          volume: 100,
          opacity: 100,
          loop: false,
          mute: false,
        },
        {
          id: 'l-cam',
          name: 'Webcam',
          clipId: null,
          path: 'camera://0',
          mediaType: 'camera',
          zIndex: 3,
          enabled: true,
          volume: 0,
          opacity: 100,
          loop: false,
          mute: true,
        },
        {
          id: 'l-mic',
          name: 'Mic Viz',
          clipId: null,
          path: 'visualizer://mic',
          mediaType: 'audio',
          zIndex: 4,
          enabled: true,
          volume: 0,
          opacity: 100,
          loop: false,
          mute: true,
          visualizerConfig: { ...DEFAULT_VISUALIZER_CONFIG, source: 'mic' },
        },
        {
          id: 'l-txt',
          name: 'Header',
          clipId: null,
          path: 'text://l-txt',
          mediaType: 'text',
          zIndex: 5,
          enabled: true,
          volume: 0,
          opacity: 95,
          loop: false,
          mute: true,
          textConfig: { ...DEFAULT_TEXT_CONFIG, text: 'Paused Ready' },
        },
      ],
      media
    );

    expect(restored.map((l) => l.id)).toEqual(['l-ok', 'l-txt']);
    expect(restored.every((l) => l.playing === false)).toBe(true);
    expect(restored[0].blendMode).toBe('screen');
    expect(restored[0].effects?.saturation).toBe(140);
    expect(restored[1].textConfig?.text).toBe('Paused Ready');
    expect(engine.getNativeAudioSuppressedLayer()).toBeNull();
  });
});

describe('Window state & auto-restore wiring invariants', () => {
  it('enables maximized first launch and atomic main window state persistence in Tauri', () => {
    const tauriConf = JSON.parse(readProjectFile('src-tauri/tauri.conf.json')) as {
      app: { windows: Array<{ label: string; maximized?: boolean }> };
    };
    const mainWin = tauriConf.app.windows.find((w) => w.label === 'main');
    expect(mainWin?.maximized).toBe(true);

    const libRs = readProjectFile('src-tauri/src/lib.rs');
    expect(libRs).toContain('const WINDOW_STATE_FILE: &str = "window-state.json";');
    expect(libRs).toContain('const LAST_SESSION_FILE: &str = "last-session.json";');
    expect(libRs).toContain('if win_for_events.label() != "main"');
    expect(libRs).toContain('tauri::WindowEvent::CloseRequested');
    expect(libRs).toContain('fn save_last_session(');
    expect(libRs).toContain('fn load_last_session(');
    expect(libRs).toContain('validate_window_rect_on_monitors(');
    expect(libRs).toContain('apply_window_state_update(');
  });

  it('guards auto-save until startup restore finishes and never auto-opens live outputs', () => {
    const app = readProjectFile('src/App.tsx');
    expect(app).toContain('const sessionReadyRef = useRef(false);');
    expect(app).toContain('if (!sessionReadyRef.current) return;');
    expect(app).toContain('sessionReadyRef.current = true;');
    expect(app).toContain('nativeLoadLastSession()');
    expect(app).toContain('nativeSaveLastSession(record)');
    expect(app).toContain("window.addEventListener('pagehide', onPageHide);");
    expect(app).toContain('setFlashActive(false);');
    expect(app).toContain('setAudioReactOn(false);');
    expect(app).toContain('engine.restoreLayersPaused(data.layers, loadedMedia)');
    expect(app).toContain('prefsLoadedFromDiskRef.current = true;');
  });
});
