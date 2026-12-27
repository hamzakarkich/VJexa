import { describe, expect, it } from 'vitest';
import {
  buildRemoteWsUrl,
  computeRemoteDeckThumbSignature,
  isValidRemotePreviewDataUrl,
  omitRemoteThumbnails,
  parseRemoteConnectionString,
  sanitizeRemoteCommand,
  type RemoteStateSnapshot,
} from '../src/lib/remoteProtocol';

describe('remoteProtocol', () => {
  it('clamps numeric commands and rejects invalid payloads', () => {
    expect(sanitizeRemoteCommand({ type: 'SET_MASTER_OPACITY', value: 140 })).toEqual({
      type: 'SET_MASTER_OPACITY',
      value: 100,
    });
    expect(sanitizeRemoteCommand({ type: 'SET_MASTER_VOLUME', value: -20 })).toEqual({
      type: 'SET_MASTER_VOLUME',
      value: 0,
    });
    expect(sanitizeRemoteCommand({ type: 'PING' })).toEqual({ type: 'PING' });
    expect(sanitizeRemoteCommand({ type: 'SET_BLACKOUT', value: 'yes' })).toBeNull();
    expect(sanitizeRemoteCommand({ type: 'SET_TRANSITION_TYPE', value: 'glitch' })).toBeNull();
    expect(sanitizeRemoteCommand({ type: 'UNKNOWN_CMD' })).toBeNull();
    expect(sanitizeRemoteCommand(null)).toBeNull();
  });

  it('builds and parses remote WebSocket connection strings cleanly', () => {
    const url = buildRemoteWsUrl('192.168.1.15', 8787, '482913');
    expect(url).toBe('ws://192.168.1.15:8787/ws?token=482913');

    const parsed = parseRemoteConnectionString(url);
    expect(parsed).toEqual({
      host: '192.168.1.15',
      port: 8787,
      pin: '482913',
    });

    expect(parseRemoteConnectionString('')).toBeNull();
    expect(buildRemoteWsUrl('http://192.168.1.20/', 8787, '12-34-56')).toBe(
      'ws://192.168.1.20:8787/ws?token=123456'
    );
    expect(buildRemoteWsUrl('::1', 8787, '654321')).toBe('ws://[::1]:8787/ws?token=654321');
    expect(buildRemoteWsUrl('[::1]', 8787, '654321')).toBe('ws://[::1]:8787/ws?token=654321');
  });

  it('validates preview frame image data URLs strictly', () => {
    expect(isValidRemotePreviewDataUrl('data:image/jpeg;base64,/9j/4AAQ')).toBe(true);
    expect(isValidRemotePreviewDataUrl('javascript:alert(1)')).toBe(false);
    expect(isValidRemotePreviewDataUrl('https://evil.example.com/a.jpg')).toBe(false);
    expect(isValidRemotePreviewDataUrl('data:image/svg+xml;base64,PHN2Zz4=')).toBe(false);
  });

  it('tracks deck thumbnail signatures and strips unchanged thumbnails cleanly', () => {
    const snapshot: RemoteStateSnapshot = {
      protocol: 1,
      appVersion: '0.2.2',
      outputWidth: 1920,
      outputHeight: 1080,
      fitMode: 'contain',
      blackout: false,
      flashActive: false,
      masterMute: false,
      masterOpacity: 100,
      masterVolume: 100,
      parallel: false,
      transitionType: 'crossfade',
      transitionMs: 400,
      bpm: 120,
      audioReactEnabled: false,
      outputLive: true,
      activeDeckId: 'd1',
      layers: [],
      decks: [
        {
          id: 'd1',
          name: 'Deck 1',
          clips: [
            {
              id: 'c1',
              name: 'Clip 1',
              deckId: 'd1',
              mediaType: 'video',
              thumbnail: 'data:image/jpeg;base64,AAAA',
              active: true,
            },
            {
              id: 'c2',
              name: 'Clip 2',
              deckId: 'd1',
              mediaType: 'image',
            },
          ],
        },
      ],
    };

    const sig1 = computeRemoteDeckThumbSignature(snapshot.decks);
    const stripped = omitRemoteThumbnails(snapshot);
    expect(stripped.decks[0].clips[0].thumbnail).toBeUndefined();
    expect(stripped.decks[0].clips[0].active).toBe(true);
    expect(snapshot.decks[0].clips[0].thumbnail).toBe('data:image/jpeg;base64,AAAA');
    expect(sig1).toBe('d1:c1:27,c2:0');
    expect(computeRemoteDeckThumbSignature(stripped.decks)).toBe('d1:c1:0,c2:0');
  });
});
