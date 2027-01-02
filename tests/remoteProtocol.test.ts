import { describe, expect, it } from 'vitest';
import {
  buildRemoteConnectionUrl,
  buildRemoteWsUrl,
  classifyLanHostKind,
  computeRemoteDeckThumbSignature,
  formatLanIpLabel,
  formatRemoteDiagnosticLine,
  formatRemoteRejectedMessage,
  formatRemoteUnreachableMessage,
  isValidRemotePreviewDataUrl,
  normalizeRemoteHost,
  omitRemoteThumbnails,
  parseRemoteConnectionString,
  reconcileOptimisticLayerOpacities,
  REMOTE_DIAG_PING_TIMEOUT_MS,
  REMOTE_INITIAL_RETRY_DELAY_MS,
  REMOTE_INITIAL_RETRY_MAX,
  REMOTE_MAX_COMMAND_ID_LEN,
  REMOTE_MAX_HOST_CANDIDATES,
  REMOTE_PING_PROBE_TIMEOUT_MS,
  REMOTE_WS_MULTI_TIMEOUT_MS,
  REMOTE_WS_SINGLE_TIMEOUT_MS,
  sanitizeDiagnosticText,
  sanitizeRemoteCommand,
  shouldRetryInitialRemoteConnect,
  type RemoteStateSnapshot,
} from '../src/lib/remoteProtocol';
import {
  validateNativePingUrl,
  validateNativeWsUrl,
} from '../src/lib/nativeRemoteClient';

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

    // Command ID length and control-char parity with Rust MAX_COMMAND_ID_LEN (256)
    const maxId = 'a'.repeat(REMOTE_MAX_COMMAND_ID_LEN);
    const overMaxId = 'a'.repeat(REMOTE_MAX_COMMAND_ID_LEN + 1);
    expect(sanitizeRemoteCommand({ type: 'REMOVE_LAYER', layerId: maxId })).toEqual({
      type: 'REMOVE_LAYER',
      layerId: maxId,
    });
    expect(sanitizeRemoteCommand({ type: 'REMOVE_LAYER', layerId: overMaxId })).toBeNull();
    expect(sanitizeRemoteCommand({ type: 'TRIGGER_CLIP', deckId: 'd1', clipId: 'c1\n' })).toBeNull();
    expect(sanitizeRemoteCommand({ type: 'TOGGLE_LAYER', layerId: 'l\x001', enabled: true })).toBeNull();
    expect(sanitizeRemoteCommand({ type: 'MOVE_LAYER', layerId: 'l1', direction: 'up' })).toEqual({
      type: 'MOVE_LAYER',
      layerId: 'l1',
      direction: 'up',
    });
    expect(sanitizeRemoteCommand({ type: 'MOVE_LAYER', layerId: 'l1', direction: 'down' })).toEqual({
      type: 'MOVE_LAYER',
      layerId: 'l1',
      direction: 'down',
    });
    expect(sanitizeRemoteCommand({ type: 'MOVE_LAYER', layerId: 'l1', direction: 'left' })).toBeNull();
    expect(sanitizeRemoteCommand({ type: 'MOVE_LAYER', layerId: '', direction: 'up' })).toBeNull();
    expect(sanitizeRemoteCommand({ type: 'MOVE_LAYER', layerId: overMaxId, direction: 'up' })).toBeNull();
  });

  it('builds and parses remote WebSocket connection strings cleanly', () => {
    const url = buildRemoteWsUrl('192.168.1.15', 8787, '482913');
    expect(url).toBe('ws://192.168.1.15:8787/ws?token=482913');

    const parsed = parseRemoteConnectionString(url);
    expect(parsed).toEqual({
      host: '192.168.1.15',
      hosts: ['192.168.1.15'],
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

  it('encodes and parses multi-IP fallback candidates with dedup, cap, and strict filtering', () => {
    const encoded = buildRemoteConnectionUrl('192.168.1.10', 8787, '123456', [
      '192.168.1.10',
      '192.168.137.1',
      '169.254.12.34',
      '127.0.0.1',
      'user@evil.example.com',
      '192.168.43.10?x=1',
      '192.168.43.11#frag',
      '192.168.43.12\\bad',
      '10.0.0.5',
    ]);
    expect(encoded).toBe(
      'ws://192.168.1.10:8787/ws?token=123456&hosts=192.168.1.10,192.168.137.1,10.0.0.5'
    );

    expect(parseRemoteConnectionString(encoded)).toEqual({
      host: '192.168.1.10',
      hosts: ['192.168.1.10', '192.168.137.1', '10.0.0.5'],
      port: 8787,
      pin: '123456',
    });

    // Caps candidate list at REMOTE_MAX_HOST_CANDIDATES (8)
    const many = Array.from({ length: 12 }, (_, i) => `192.168.1.${i + 10}`);
    const cappedUrl = buildRemoteConnectionUrl(many[0], 8787, '654321', many.slice(1));
    const cappedParsed = parseRemoteConnectionString(cappedUrl);
    expect(cappedParsed?.hosts).toHaveLength(REMOTE_MAX_HOST_CANDIDATES);
    expect(cappedParsed?.hosts[0]).toBe('192.168.1.10');
    expect(cappedParsed?.hosts[REMOTE_MAX_HOST_CANDIDATES - 1]).toBe('192.168.1.17');

    // Keeps loopback when it is the only host
    expect(parseRemoteConnectionString('ws://127.0.0.1:8787/ws?token=111111')).toEqual({
      host: '127.0.0.1',
      hosts: ['127.0.0.1'],
      port: 8787,
      pin: '111111',
    });

    // Rejects adversarial and invalid inputs
    expect(normalizeRemoteHost('user@192.168.1.10')).toBe('');
    expect(normalizeRemoteHost('192.168.1.10\\evil')).toBe('');
    expect(normalizeRemoteHost('192.168.1.10?foo=bar')).toBe('');
    expect(normalizeRemoteHost('192.168.1.10#frag')).toBe('');
    expect(normalizeRemoteHost('192.168.1.10\r\nX')).toBe('');
    expect(normalizeRemoteHost('192.168.1.10 11')).toBe('');
    expect(parseRemoteConnectionString('ws://user@192.168.1.10:8787/ws?token=123456')).toBeNull();
    expect(parseRemoteConnectionString('ws://@192.168.1.10:8787/ws?token=123456')).toBeNull();
    expect(parseRemoteConnectionString('ws://192.168.1.10\\@evil.com:8787/ws?token=123456')).toBeNull();
    expect(parseRemoteConnectionString('ws://192.168.1.10:0/ws?token=123456')).toBeNull();
    expect(parseRemoteConnectionString('ws://192.168.1.10:99999/ws?token=123456')).toBeNull();
    expect(parseRemoteConnectionString('ws://169.254.1.5:8787/ws?token=123456')).toBeNull();
    expect(parseRemoteConnectionString('ws://192.168.1.10:8787/ws\n?token=123456')).toBeNull();
  });

  it('classifies LAN, mobile hotspot, and USB/other IPv4 addresses', () => {
    expect(classifyLanHostKind('192.168.1.42')).toBe('lan');
    expect(classifyLanHostKind('10.0.0.15')).toBe('lan');
    expect(classifyLanHostKind('172.16.4.12')).toBe('lan');
    expect(classifyLanHostKind('172.31.255.1')).toBe('lan');
    expect(classifyLanHostKind('192.168.137.1')).toBe('hotspot');
    expect(classifyLanHostKind('192.168.43.100')).toBe('hotspot');
    expect(classifyLanHostKind('192.168.225.25')).toBe('hotspot');
    expect(classifyLanHostKind('172.20.10.2')).toBe('hotspot');
    expect(classifyLanHostKind('203.0.113.10')).toBe('usb-or-other');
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

  it('keeps mobile Wi-Fi wake timeouts generous and formats accurate reachability errors', () => {
    expect(REMOTE_PING_PROBE_TIMEOUT_MS).toBeGreaterThanOrEqual(4500);
    expect(REMOTE_DIAG_PING_TIMEOUT_MS).toBeGreaterThanOrEqual(2000);
    expect(REMOTE_WS_MULTI_TIMEOUT_MS).toBeGreaterThanOrEqual(3000);
    expect(REMOTE_WS_SINGLE_TIMEOUT_MS).toBeGreaterThanOrEqual(5000);

    const unreachable = formatRemoteUnreachableMessage('192.168.1.101:8787', false);
    expect(unreachable).toContain('192.168.1.101:8787');
    expect(unreachable).toContain('Could not reach');
    expect(unreachable).toContain('Windows Firewall');
    expect(unreachable).toContain('AP/client isolation');
    expect(unreachable).not.toContain('PIN');

    const timedOut = formatRemoteUnreachableMessage('192.168.1.101:8787', true);
    expect(timedOut).toContain('192.168.1.101:8787');
    expect(timedOut).toContain('Timed out');

    const rejected = formatRemoteRejectedMessage('192.168.1.101:8787');
    expect(rejected).toContain('192.168.1.101:8787');
    expect(rejected).toContain('PIN');
    expect(rejected).toContain('rate-limited');
    expect(rejected).toContain('max connected remotes');
  });

  it('labels detected LAN, hotspot, and USB adapter IPs cleanly', () => {
    expect(formatLanIpLabel('192.168.1.42')).toBe('Wi-Fi / LAN');
    expect(formatLanIpLabel('10.0.0.15')).toBe('Wi-Fi / LAN');
    expect(formatLanIpLabel('192.168.137.1')).toBe('Hotspot');
    expect(formatLanIpLabel('192.168.43.10')).toBe('Hotspot');
    expect(formatLanIpLabel('172.20.10.2')).toBe('Hotspot');
    expect(formatLanIpLabel('203.0.113.10')).toBe('USB / Other');
  });

  it('normalizes manual ws:// and pasted http:// input edge cases', () => {
    expect(parseRemoteConnectionString('  WS://192.168.1.101:8787/  ')).toEqual({
      host: '192.168.1.101',
      hosts: ['192.168.1.101'],
      port: 8787,
      pin: '',
    });
    expect(parseRemoteConnectionString('http://192.168.1.101:8787/ping')).toEqual({
      host: '192.168.1.101',
      hosts: ['192.168.1.101'],
      port: 8787,
      pin: '',
    });
    expect(parseRemoteConnectionString('HTTP://192.168.1.101/')).toEqual({
      host: '192.168.1.101',
      hosts: ['192.168.1.101'],
      port: 8787,
      pin: '',
    });
    expect(parseRemoteConnectionString('ws://192.168.1.101:8787/ws/?pin=482913')).toEqual({
      host: '192.168.1.101',
      hosts: ['192.168.1.101'],
      port: 8787,
      pin: '482913',
    });
  });

  it('formats non-sensitive diagnostics without ever leaking the PIN or query token', () => {
    expect(sanitizeDiagnosticText('ws://192.168.1.101:8787/ws?token=482913 failed', '482913')).toBe(
      'ws://192.168.1.101:8787/ws?token=[redacted] failed'
    );
    expect(sanitizeDiagnosticText('bad pin 482913', '482913')).toBe('bad pin [redacted]');

    const line = formatRemoteDiagnosticLine(
      {
        wsCloseCode: 1006,
        wsCloseReason: 'rejected token=482913',
        pingError: 'TypeError: Failed to fetch',
        pingStatus: null,
        origin: 'http://localhost',
      },
      '482913'
    );
    expect(line).toBe(
      'Details: ws close 1006 (rejected token=[redacted]) · ping: TypeError: Failed to fetch · origin: http://localhost · http: n/a'
    );
    expect(line).not.toContain('482913');

    const pnaMsg = formatRemoteUnreachableMessage(
      '192.168.1.101:8787',
      false,
      {
        wsCloseCode: 1006,
        pingError: 'TypeError: Failed to fetch',
        pingStatus: null,
        origin: 'http://localhost',
      },
      '482913'
    );
    expect(pnaMsg).toContain('WebView blocked or failed the local network request');
    expect(pnaMsg).toContain('Details: ws close 1006');
    expect(pnaMsg).not.toContain('482913');

    const http403Msg = formatRemoteUnreachableMessage(
      '192.168.1.101:8787',
      false,
      { wsCloseCode: 1006, pingStatus: 403, origin: 'http://localhost' },
      '482913'
    );
    expect(http403Msg).toContain('HTTP 403');
    expect(http403Msg).toContain('http: 403');

    const rejMsg = formatRemoteRejectedMessage(
      '192.168.1.101:8787',
      { wsCloseCode: 1006, pingStatus: 200, origin: 'http://localhost' },
      '482913'
    );
    expect(rejMsg).toContain('Details: ws close 1006 · ping: HTTP 200 · origin: http://localhost · http: 200');

    const nativeErr = formatRemoteDiagnosticLine(
      {
        wsCloseCode: 1002,
        wsError: 'HTTP 401: invalid token=482913',
        wsHttpStatus: 401,
        origin: 'native-android',
      },
      '482913'
    );
    expect(nativeErr).toBe(
      'Details: ws close 1002 (HTTP 401: invalid token=[redacted]) · ping: n/a · origin: native-android · http: 401'
    );
    expect(nativeErr).not.toContain('482913');
  });

  it('validates native Android ping and WebSocket URLs strictly', () => {
    expect(validateNativePingUrl('http://192.168.1.101:8787/ping')).toBe(
      'http://192.168.1.101:8787/ping'
    );
    expect(validateNativePingUrl('http://192.168.1.101:8787/health')).toBe(
      'http://192.168.1.101:8787/health'
    );
    expect(validateNativePingUrl('http://[::1]:8787/ping')).toBe('http://[::1]:8787/ping');
    expect(validateNativePingUrl('https://192.168.1.101:8787/ping')).toBeNull();
    expect(validateNativePingUrl('http://192.168.1.101:80/ping')).toBeNull();
    expect(validateNativePingUrl('http://192.168.1.101:8787/admin')).toBeNull();
    expect(validateNativePingUrl('http://192.168.1.101:8787/ping?x=1')).toBeNull();
    expect(validateNativePingUrl('http://user@192.168.1.101:8787/ping')).toBeNull();

    expect(validateNativeWsUrl('ws://192.168.1.101:8787/ws?token=482913')).toBe(
      'ws://192.168.1.101:8787/ws?token=482913'
    );
    expect(validateNativeWsUrl('wss://192.168.1.101:8787/ws?token=482913')).toBeNull();
    expect(validateNativeWsUrl('ws://192.168.1.101:80/ws?token=482913')).toBeNull();
    expect(validateNativeWsUrl('ws://192.168.1.101:8787/other?token=482913')).toBeNull();
    expect(validateNativeWsUrl('ws://192.168.1.101:8787/ws?token=abc')).toBeNull();
    expect(validateNativeWsUrl('ws://192.168.1.101:8787/ws?token=482913&extra=1')).toBeNull();
    expect(validateNativeWsUrl('ws://user@192.168.1.101:8787/ws?token=482913')).toBeNull();
  });

  it('retries initial manual connect at most once only for transient Wi-Fi/timeout failures', () => {
    expect(REMOTE_INITIAL_RETRY_MAX).toBe(1);
    expect(REMOTE_INITIAL_RETRY_DELAY_MS).toBe(800);

    const base = {
      isReconnect: false,
      manualRetryCount: 0,
      manualDisconnect: false,
      authRejected: false,
      hasPin: true,
      timedOut: false,
      wsCloseCode: null as number | null,
      wsError: '',
      wsHttpStatus: null as number | null,
      pingError: '',
      pingStatus: null as number | null,
    };

    // Allows 1 retry for timeout, SocketTimeoutException, or transient ws close 1006.
    expect(shouldRetryInitialRemoteConnect({ ...base, timedOut: true })).toBe(true);
    expect(
      shouldRetryInitialRemoteConnect({ ...base, pingError: 'SocketTimeoutException: failed to connect' })
    ).toBe(true);
    expect(shouldRetryInitialRemoteConnect({ ...base, wsCloseCode: 1006 })).toBe(true);

    // Stops on attempt 2 (manualRetryCount >= 1).
    expect(
      shouldRetryInitialRemoteConnect({ ...base, timedOut: true, manualRetryCount: 1 })
    ).toBe(false);

    // Never retries background reconnect loop, manual disconnect, auth rejection, or missing PIN.
    expect(shouldRetryInitialRemoteConnect({ ...base, timedOut: true, isReconnect: true })).toBe(false);
    expect(shouldRetryInitialRemoteConnect({ ...base, timedOut: true, manualDisconnect: true })).toBe(false);
    expect(shouldRetryInitialRemoteConnect({ ...base, timedOut: true, authRejected: true })).toBe(false);
    expect(shouldRetryInitialRemoteConnect({ ...base, timedOut: true, hasPin: false })).toBe(false);

    // Never retries explicit HTTP rejections (401/403/429/503) on either WS or /ping.
    for (const status of [401, 403, 429, 503]) {
      expect(
        shouldRetryInitialRemoteConnect({ ...base, wsCloseCode: 1006, wsHttpStatus: status })
      ).toBe(false);
      expect(
        shouldRetryInitialRemoteConnect({ ...base, timedOut: true, pingStatus: status })
      ).toBe(false);
    }

    // Non-transient close without timeout does not retry.
    expect(shouldRetryInitialRemoteConnect({ ...base, wsCloseCode: 1002 })).toBe(false);
  });

  it('clears confirmed or removed optimistic layer opacity overrides without unnecessary copies', () => {
    const empty = {};
    expect(reconcileOptimisticLayerOpacities(empty, [{ id: 'l1', opacity: 50 }])).toBe(empty);

    const pending = { l1: 60, l2: 30, removed: 80 };
    const next = reconcileOptimisticLayerOpacities(pending, [
      { id: 'l1', opacity: 61 },
      { id: 'l2', opacity: 90 },
    ]);
    expect(next).toEqual({ l2: 30 });

    const unchanged = { l2: 30 };
    expect(reconcileOptimisticLayerOpacities(unchanged, [{ id: 'l2', opacity: 90 }])).toBe(
      unchanged
    );
  });
});
