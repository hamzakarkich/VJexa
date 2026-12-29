import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import { sanitizeDiagnosticText } from './remoteProtocol';

export interface NativePingResult {
  ok: boolean;
  status: number | null;
  body: string;
  error: string;
}

export interface NativeWsErrorEvent {
  message: string;
  httpStatus?: number | null;
}

export interface NativeWsCloseEvent {
  code: number;
  reason?: string;
}

export interface LocalNetworkPermissionResult {
  granted: boolean;
  error: string | null;
}

const DEFAULT_LOCAL_NETWORK_DENIED_MSG =
  'Local network permission denied. Allow Nearby devices / Local network access in Android Settings for VJexa to connect to Desktop.';

interface VjexaNativeRemotePluginInterface {
  requestLocalNetworkPermission(): Promise<{ granted: boolean; message?: string }>;
  ping(options: { url: string; timeoutMs?: number }): Promise<NativePingResult>;
  connect(options: { url: string; timeoutMs?: number }): Promise<{ started: boolean }>;
  send(options: { text: string }): Promise<{ ok: boolean }>;
  disconnect(): Promise<{ ok: boolean }>;
  addListener(eventName: 'open', listenerFunc: () => void): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'message',
    listenerFunc: (event: { data: string }) => void
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'close',
    listenerFunc: (event: NativeWsCloseEvent) => void
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'error',
    listenerFunc: (event: NativeWsErrorEvent) => void
  ): Promise<PluginListenerHandle>;
}

const nativePlugin = registerPlugin<VjexaNativeRemotePluginInterface>('VjexaNativeRemote');

const CONTROL_OR_SPACE_RE = /[\x00-\x1f\x7f\s]/;
const DIGITS_ONLY_RE = /^[0-9]{1,8}$/;
const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const HOSTNAME_RE =
  /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;
const IPV6_BODY_RE = /^[0-9A-Fa-f:.]+$/;

function isValidHostString(rawHost: string): boolean {
  if (!rawHost || CONTROL_OR_SPACE_RE.test(rawHost)) return false;
  if (rawHost.startsWith('[') && rawHost.endsWith(']')) {
    const inner = rawHost.slice(1, -1);
    return inner.includes(':') && IPV6_BODY_RE.test(inner);
  }
  const m = IPV4_RE.exec(rawHost);
  if (m) {
    return [m[1], m[2], m[3], m[4]].every((part) => {
      const n = Number(part);
      return Number.isInteger(n) && n >= 0 && n <= 255;
    });
  }
  return HOSTNAME_RE.test(rawHost);
}

/**
 * Validates that a ping URL targets strictly `http://<host>:<1024..65535>/ping` or `/health`
 * with no credentials, query string, or fragment.
 */
export function validateNativePingUrl(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_OR_SPACE_RE.test(trimmed) || trimmed.includes('\\')) return null;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'http:') return null;
    if (u.username || u.password || u.search || u.hash) return null;
    if (!isValidHostString(u.hostname)) return null;
    if (!u.port) return null;
    const port = Number(u.port);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) return null;
    if (u.pathname !== '/ping' && u.pathname !== '/health') return null;
    return `http://${u.hostname}:${port}${u.pathname}`;
  } catch {
    return null;
  }
}

/**
 * Validates that a WebSocket URL targets strictly `ws://<host>:<1024..65535>/ws?token=<digits>`.
 */
export function validateNativeWsUrl(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_OR_SPACE_RE.test(trimmed) || trimmed.includes('\\')) return null;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'ws:') return null;
    if (u.username || u.password || u.hash) return null;
    if (!isValidHostString(u.hostname)) return null;
    if (!u.port) return null;
    const port = Number(u.port);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) return null;
    if (u.pathname !== '/ws') return null;
    const keys = Array.from(u.searchParams.keys());
    if (keys.length !== 1 || keys[0] !== 'token') return null;
    const token = u.searchParams.get('token') ?? '';
    if (!DIGITS_ONLY_RE.test(token)) return null;
    return `ws://${u.hostname}:${port}/ws?token=${token}`;
  } catch {
    return null;
  }
}

/**
 * Returns true when running inside the native Capacitor Android shell where
 * the OkHttp `VjexaNativeRemote` plugin bypasses Android WebView quirks.
 */
export function isNativeRemoteAvailable(): boolean {
  try {
    return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
  } catch {
    return false;
  }
}

/**
 * Ensures Android 17 (API 37+) ACCESS_LOCAL_NETWORK runtime permission is granted
 * before firing parallel LAN `/ping` probes or opening the native WebSocket.
 * Resolves `{ granted: true, error: null }` immediately on non-Android platforms.
 */
export async function ensureNativeLocalNetworkPermission(): Promise<LocalNetworkPermissionResult> {
  if (!isNativeRemoteAvailable()) {
    return { granted: true, error: null };
  }
  try {
    const res = await nativePlugin.requestLocalNetworkPermission();
    if (res?.granted) {
      return { granted: true, error: null };
    }
    const msg =
      typeof res?.message === 'string' && res.message.trim()
        ? sanitizeDiagnosticText(res.message)
        : DEFAULT_LOCAL_NETWORK_DENIED_MSG;
    return { granted: false, error: msg };
  } catch (err) {
    const raw =
      err instanceof Error ? `${err.name}: ${err.message}` : String(err || 'permission failed');
    return {
      granted: false,
      error: `${DEFAULT_LOCAL_NETWORK_DENIED_MSG} (${sanitizeDiagnosticText(raw)})`,
    };
  }
}

export async function nativeRemotePing(
  url: string,
  timeoutMs = 2800,
  signal?: AbortSignal
): Promise<NativePingResult> {
  const safeUrl = validateNativePingUrl(url);
  if (!safeUrl) {
    return { ok: false, status: null, body: '', error: 'Invalid LAN ping URL' };
  }
  if (signal?.aborted) {
    return { ok: false, status: null, body: '', error: 'AbortError: aborted' };
  }
  if (!isNativeRemoteAvailable()) {
    try {
      const res = await fetch(safeUrl, {
        method: 'GET',
        cache: 'no-store',
        signal,
      });
      const body = await res.text().catch(() => '');
      return {
        ok: res.ok,
        status: res.status,
        body,
        error: res.ok ? '' : `HTTP ${res.status}`,
      };
    } catch (err) {
      const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err || 'fetch failed');
      return { ok: false, status: null, body: '', error: sanitizeDiagnosticText(msg) };
    }
  }

  try {
    const res = await nativePlugin.ping({ url: safeUrl, timeoutMs });
    return {
      ok: Boolean(res?.ok),
      status: typeof res?.status === 'number' ? res.status : null,
      body: typeof res?.body === 'string' ? res.body : '',
      error: typeof res?.error === 'string' ? sanitizeDiagnosticText(res.error) : '',
    };
  } catch (err) {
    const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err || 'native ping failed');
    return { ok: false, status: null, body: '', error: sanitizeDiagnosticText(msg) };
  }
}

export interface RemoteSocketLike {
  readonly readyState: number;
  readonly isNative: boolean;
  onopen: (() => void) | null;
  onmessage: ((event: { data: string }) => void) | null;
  onerror: ((event: { message?: string; httpStatus?: number | null }) => void) | null;
  onclose: ((event: { code: number; reason: string }) => void) | null;
  send(text: string): void;
  close(): void;
}

const WS_CONNECTING = 0;
const WS_OPEN = 1;
const WS_CLOSING = 2;
const WS_CLOSED = 3;

export function openRemoteSocket(url: string, timeoutMs = 4500, secretPin?: string): RemoteSocketLike {
  if (!isNativeRemoteAvailable()) {
    const ws = new WebSocket(url);
    const adapter: RemoteSocketLike = {
      get readyState() {
        return ws.readyState;
      },
      isNative: false,
      onopen: null,
      onmessage: null,
      onerror: null,
      onclose: null,
      send(text: string) {
        ws.send(text);
      },
      close() {
        ws.close();
      },
    };
    ws.onopen = () => adapter.onopen?.();
    ws.onmessage = (ev) => adapter.onmessage?.({ data: String(ev.data) });
    ws.onerror = () => adapter.onerror?.({});
    ws.onclose = (ev) => adapter.onclose?.({ code: ev.code, reason: ev.reason || '' });
    return adapter;
  }

  let state = WS_CONNECTING;
  let closedByCaller = false;
  let listenersRemoved = false;
  const handles: PluginListenerHandle[] = [];

  const cleanupListeners = () => {
    if (listenersRemoved) return;
    listenersRemoved = true;
    while (handles.length > 0) {
      const h = handles.pop();
      void h?.remove().catch(() => {});
    }
  };

  const adapter: RemoteSocketLike = {
    get readyState() {
      return state;
    },
    isNative: true,
    onopen: null,
    onmessage: null,
    onerror: null,
    onclose: null,
    send(text: string) {
      if (state !== WS_OPEN) return;
      void nativePlugin.send({ text }).catch(() => {});
    },
    close() {
      if (state === WS_CLOSED || closedByCaller) return;
      closedByCaller = true;
      state = WS_CLOSING;
      void nativePlugin
        .disconnect()
        .catch(() => {})
        .finally(() => {
          if (state !== WS_CLOSED) {
            state = WS_CLOSED;
            cleanupListeners();
          }
        });
    },
  };

  const safeUrl = validateNativeWsUrl(url);
  if (!safeUrl) {
    queueMicrotask(() => {
      if (closedByCaller) return;
      state = WS_CLOSED;
      adapter.onerror?.({ message: 'Invalid LAN WebSocket URL', httpStatus: null });
      adapter.onclose?.({ code: 1006, reason: 'Invalid LAN WebSocket URL' });
    });
    return adapter;
  }

  void (async () => {
    try {
      const hOpen = await nativePlugin.addListener('open', () => {
        if (closedByCaller) {
          void nativePlugin.disconnect().catch(() => {});
          return;
        }
        state = WS_OPEN;
        adapter.onopen?.();
      });
      const hMsg = await nativePlugin.addListener('message', (ev) => {
        if (closedByCaller) return;
        adapter.onmessage?.({ data: typeof ev?.data === 'string' ? ev.data : '' });
      });
      const hErr = await nativePlugin.addListener('error', (ev) => {
        if (closedByCaller) return;
        const msg = sanitizeDiagnosticText(ev?.message || 'Native connection error', secretPin);
        adapter.onerror?.({
          message: msg,
          httpStatus: typeof ev?.httpStatus === 'number' ? ev.httpStatus : null,
        });
      });
      const hClose = await nativePlugin.addListener('close', (ev) => {
        state = WS_CLOSED;
        cleanupListeners();
        if (closedByCaller) return;
        adapter.onclose?.({
          code: typeof ev?.code === 'number' ? ev.code : 1006,
          reason: sanitizeDiagnosticText(ev?.reason || '', secretPin),
        });
      });

      if (closedByCaller) {
        void hOpen.remove().catch(() => {});
        void hMsg.remove().catch(() => {});
        void hErr.remove().catch(() => {});
        void hClose.remove().catch(() => {});
        return;
      }

      handles.push(hOpen, hMsg, hErr, hClose);
      await nativePlugin.connect({ url: safeUrl, timeoutMs });
    } catch (err) {
      if (closedByCaller) return;
      state = WS_CLOSED;
      cleanupListeners();
      const rawMsg =
        err instanceof Error ? `${err.name}: ${err.message}` : String(err || 'connect failed');
      const msg = sanitizeDiagnosticText(rawMsg, secretPin);
      adapter.onerror?.({ message: msg, httpStatus: null });
      adapter.onclose?.({ code: 1006, reason: msg });
    }
  })();

  return adapter;
}
