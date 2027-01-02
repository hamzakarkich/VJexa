import type { BlendMode, FitMode, TransitionType } from '../types';

export const REMOTE_DEFAULT_PORT = 8787;
export const REMOTE_PROTOCOL_VERSION = 1;
export const REMOTE_PING_PROBE_TIMEOUT_MS = 4500;
export const REMOTE_DIAG_PING_TIMEOUT_MS = 2500;
export const REMOTE_WS_SINGLE_TIMEOUT_MS = 5000;
export const REMOTE_WS_MULTI_TIMEOUT_MS = 3500;
export const REMOTE_INITIAL_RETRY_MAX = 1;
export const REMOTE_INITIAL_RETRY_DELAY_MS = 800;

export type RemoteConnectionStatus =
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'auth-error'
  | 'error';

export interface RemoteServerStatus {
  running: boolean;
  port: number;
  hostIps: string[];
  primaryIp: string | null;
  pin: string;
  wsUrl: string | null;
  clientCount: number;
  error: string | null;
  lastRejection?: string | null;
}

export interface RemoteDiagnosticsInfo {
  wsCloseCode?: number | null;
  wsCloseReason?: string;
  wsHttpStatus?: number | null;
  wsError?: string;
  pingError?: string;
  pingStatus?: number | null;
  origin?: string;
}

export interface RemoteFirewallStatus {
  supported: boolean;
  rulePresent: boolean;
  allowedPrivate: boolean;
  allowedPublic: boolean;
  portMatches: boolean;
  needsFix: boolean;
  error: string | null;
}

export function formatLanIpLabel(ip: string): string {
  const kind = classifyLanHostKind(ip);
  if (kind === 'hotspot') return 'Hotspot';
  if (kind === 'lan') return 'Wi-Fi / LAN';
  return 'USB / Other';
}

export interface RemoteLayerSummary {
  id: string;
  name: string;
  mediaType: 'video' | 'image' | 'text' | 'camera' | 'audio';
  enabled: boolean;
  playing: boolean;
  opacity: number;
  blendMode: BlendMode;
  zIndex: number;
}

export interface RemoteClipSummary {
  id: string;
  name: string;
  deckId: string;
  mediaType: 'video' | 'image' | 'text' | 'camera' | 'audio';
  thumbnail?: string;
  active?: boolean;
}

export interface RemoteDeckSummary {
  id: string;
  name: string;
  clips: RemoteClipSummary[];
}

export interface RemoteStateSnapshot {
  protocol: number;
  appVersion: string;
  outputWidth: number;
  outputHeight: number;
  fitMode: FitMode;
  blackout: boolean;
  flashActive: boolean;
  masterMute: boolean;
  masterOpacity: number;
  masterVolume: number;
  parallel: boolean;
  transitionType: TransitionType;
  transitionMs: number;
  bpm: number;
  audioReactEnabled: boolean;
  outputLive: boolean;
  activeDeckId: string | null;
  layers: RemoteLayerSummary[];
  decks: RemoteDeckSummary[];
}

export type RemoteCommand =
  | { type: 'REQUEST_STATE' }
  | { type: 'PING' }
  | { type: 'SET_BLACKOUT'; value: boolean }
  | { type: 'SET_FLASH'; value: boolean }
  | { type: 'SET_MASTER_MUTE'; value: boolean }
  | { type: 'SET_MASTER_OPACITY'; value: number }
  | { type: 'SET_MASTER_VOLUME'; value: number }
  | { type: 'SET_PARALLEL'; value: boolean }
  | { type: 'SET_TRANSITION_TYPE'; value: TransitionType }
  | { type: 'SET_TRANSITION_MS'; value: number }
  | { type: 'SET_FIT_MODE'; value: FitMode }
  | { type: 'SET_AUDIO_REACT'; value: boolean }
  | { type: 'TAP_BPM' }
  | { type: 'TRIGGER_CLIP'; deckId: string; clipId: string }
  | { type: 'STOP_ALL_LAYERS' }
  | { type: 'TOGGLE_LAYER'; layerId: string; enabled: boolean }
  | { type: 'SET_LAYER_OPACITY'; layerId: string; opacity: number }
  | { type: 'SET_LAYER_BLEND'; layerId: string; blendMode: BlendMode }
  | { type: 'MOVE_LAYER'; layerId: string; direction: 'up' | 'down' }
  | { type: 'REMOVE_LAYER'; layerId: string };

export type RemoteServerMessage =
  | { type: 'STATE'; payload: RemoteStateSnapshot }
  | { type: 'PREVIEW_FRAME'; dataUrl: string; width: number; height: number }
  | { type: 'PONG' }
  | { type: 'AUTH_ERROR'; message: string };

export interface RemoteClientEnvelope {
  type: 'COMMAND';
  command: RemoteCommand;
}

const VALID_TRANSITIONS: ReadonlySet<string> = new Set([
  'crossfade',
  'dip-to-black',
  'additive',
  'wipe',
]);

const VALID_BLENDS: ReadonlySet<string> = new Set([
  'normal',
  'screen',
  'add',
  'multiply',
]);

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function clampRange(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export const REMOTE_MAX_COMMAND_ID_LEN = 256;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

function isValidCommandId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= REMOTE_MAX_COMMAND_ID_LEN &&
    !CONTROL_CHAR_RE.test(value)
  );
}

export function sanitizeRemoteCommand(raw: unknown): RemoteCommand | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const type = typeof obj.type === 'string' ? obj.type : '';

  switch (type) {
    case 'REQUEST_STATE':
      return { type: 'REQUEST_STATE' };
    case 'PING':
      return { type: 'PING' };
    case 'TAP_BPM':
      return { type: 'TAP_BPM' };
    case 'STOP_ALL_LAYERS':
      return { type: 'STOP_ALL_LAYERS' };
    case 'SET_BLACKOUT':
      return typeof obj.value === 'boolean' ? { type: 'SET_BLACKOUT', value: obj.value } : null;
    case 'SET_FLASH':
      return typeof obj.value === 'boolean' ? { type: 'SET_FLASH', value: obj.value } : null;
    case 'SET_MASTER_MUTE':
      return typeof obj.value === 'boolean' ? { type: 'SET_MASTER_MUTE', value: obj.value } : null;
    case 'SET_PARALLEL':
      return typeof obj.value === 'boolean' ? { type: 'SET_PARALLEL', value: obj.value } : null;
    case 'SET_AUDIO_REACT':
      return typeof obj.value === 'boolean' ? { type: 'SET_AUDIO_REACT', value: obj.value } : null;
    case 'SET_MASTER_OPACITY':
      return isFiniteNumber(obj.value)
        ? { type: 'SET_MASTER_OPACITY', value: Math.round(clampRange(obj.value, 0, 100)) }
        : null;
    case 'SET_MASTER_VOLUME':
      return isFiniteNumber(obj.value)
        ? { type: 'SET_MASTER_VOLUME', value: Math.round(clampRange(obj.value, 0, 100)) }
        : null;
    case 'SET_TRANSITION_MS':
      return isFiniteNumber(obj.value)
        ? { type: 'SET_TRANSITION_MS', value: Math.round(clampRange(obj.value, 0, 5000)) }
        : null;
    case 'SET_TRANSITION_TYPE':
      return typeof obj.value === 'string' && VALID_TRANSITIONS.has(obj.value)
        ? { type: 'SET_TRANSITION_TYPE', value: obj.value as TransitionType }
        : null;
    case 'SET_FIT_MODE':
      return obj.value === 'contain' || obj.value === 'cover'
        ? { type: 'SET_FIT_MODE', value: obj.value }
        : null;
    case 'TRIGGER_CLIP':
      return isValidCommandId(obj.deckId) && isValidCommandId(obj.clipId)
        ? { type: 'TRIGGER_CLIP', deckId: obj.deckId, clipId: obj.clipId }
        : null;
    case 'TOGGLE_LAYER':
      return isValidCommandId(obj.layerId) && typeof obj.enabled === 'boolean'
        ? { type: 'TOGGLE_LAYER', layerId: obj.layerId, enabled: obj.enabled }
        : null;
    case 'SET_LAYER_OPACITY':
      return isValidCommandId(obj.layerId) && isFiniteNumber(obj.opacity)
        ? {
            type: 'SET_LAYER_OPACITY',
            layerId: obj.layerId,
            opacity: Math.round(clampRange(obj.opacity, 0, 100)),
          }
        : null;
    case 'SET_LAYER_BLEND':
      return isValidCommandId(obj.layerId) &&
        typeof obj.blendMode === 'string' &&
        VALID_BLENDS.has(obj.blendMode)
        ? {
            type: 'SET_LAYER_BLEND',
            layerId: obj.layerId,
            blendMode: obj.blendMode as BlendMode,
          }
        : null;
    case 'MOVE_LAYER':
      return isValidCommandId(obj.layerId) &&
        (obj.direction === 'up' || obj.direction === 'down')
        ? {
            type: 'MOVE_LAYER',
            layerId: obj.layerId,
            direction: obj.direction,
          }
        : null;
    case 'REMOVE_LAYER':
      return isValidCommandId(obj.layerId)
        ? { type: 'REMOVE_LAYER', layerId: obj.layerId }
        : null;
    default:
      return null;
  }
}

export const REMOTE_MAX_HOST_CANDIDATES = 8;

export type LanHostKind = 'hotspot' | 'lan' | 'usb-or-other';

const CONTROL_OR_SPACE_RE = /[\x00-\x1f\x7f\s]/;
const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const HOSTNAME_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;
const IPV6_BODY_RE = /^[0-9A-Fa-f:.]+$/;

function parseIpv4Octets(host: string): [number, number, number, number] | null {
  const m = IPV4_RE.exec(host);
  if (!m) return null;
  const octets = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])] as [
    number,
    number,
    number,
    number,
  ];
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return octets;
}

function isLoopbackHost(host: string): boolean {
  const lower = host.toLowerCase();
  if (lower === 'localhost' || lower === '::1') return true;
  const octets = parseIpv4Octets(host);
  return octets !== null && octets[0] === 127;
}

function isLinkLocalIpv4(host: string): boolean {
  const octets = parseIpv4Octets(host);
  return octets !== null && octets[0] === 169 && octets[1] === 254;
}

export function normalizeRemoteHost(raw: string): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (CONTROL_OR_SPACE_RE.test(trimmed)) return '';
  if (
    trimmed.includes('@') ||
    trimmed.includes('\\') ||
    trimmed.includes('?') ||
    trimmed.includes('#')
  ) {
    return '';
  }

  let candidate = trimmed
    .replace(/^wss?:\/\//i, '')
    .replace(/^https?:\/\//i, '')
    .split('/')[0]
    .trim();
  if (!candidate) return '';

  // Bracketed IPv6, with optional :port suffix.
  if (candidate.startsWith('[')) {
    const closeIdx = candidate.indexOf(']');
    if (closeIdx <= 1) return '';
    const inner = candidate.slice(1, closeIdx);
    const rest = candidate.slice(closeIdx + 1);
    if (rest && !/^:\d{1,5}$/.test(rest)) return '';
    if (!inner.includes(':') || !IPV6_BODY_RE.test(inner)) return '';
    return inner;
  }

  // Bare IPv6 (more than one colon, no brackets).
  const colonCount = (candidate.match(/:/g) ?? []).length;
  if (colonCount > 1) {
    if (!IPV6_BODY_RE.test(candidate)) return '';
    return candidate;
  }

  // IPv4 or hostname, with optional :port suffix.
  if (colonCount === 1) {
    const [hostPart, portPart] = candidate.split(':');
    if (!hostPart || !/^\d{1,5}$/.test(portPart)) return '';
    candidate = hostPart;
  }

  const ipv4 = parseIpv4Octets(candidate);
  if (ipv4) {
    return `${ipv4[0]}.${ipv4[1]}.${ipv4[2]}.${ipv4[3]}`;
  }
  if (!HOSTNAME_RE.test(candidate)) return '';
  return candidate;
}

export function classifyLanHostKind(ip: string): LanHostKind {
  const normalized = normalizeRemoteHost(ip);
  const octets = parseIpv4Octets(normalized);
  if (!octets) return 'usb-or-other';
  const [a, b, c] = octets;

  // Common Mobile Hotspot subnets:
  // Windows Mobile Hotspot (192.168.137.*), Android Hotspot (192.168.43.*, 192.168.225.*),
  // and iPhone Personal Hotspot (172.20.10.*).
  if (
    (a === 192 && b === 168 && (c === 137 || c === 43 || c === 225)) ||
    (a === 172 && b === 20 && c === 10)
  ) {
    return 'hotspot';
  }

  // Standard RFC 1918 private LAN ranges.
  if (a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31)) {
    return 'lan';
  }

  return 'usb-or-other';
}

export function sanitizeRemoteHosts(
  rawHosts: readonly string[],
  primaryHost?: string
): string[] {
  const seen = new Set<string>();
  const nonLoopback: string[] = [];
  const loopbacks: string[] = [];

  const inputs = primaryHost !== undefined ? [primaryHost, ...rawHosts] : rawHosts;
  for (const item of inputs) {
    const clean = normalizeRemoteHost(item);
    if (!clean) continue;
    if (isLinkLocalIpv4(clean)) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (isLoopbackHost(clean)) {
      loopbacks.push(clean);
    } else {
      nonLoopback.push(clean);
    }
  }

  const ordered = nonLoopback.length > 0 ? nonLoopback : loopbacks;
  return ordered.slice(0, REMOTE_MAX_HOST_CANDIDATES);
}

export function formatRemoteHostPort(host: string, port: number): string {
  const cleanHost = normalizeRemoteHost(host);
  const safePort = Number.isInteger(port) && port > 0 && port <= 65535 ? port : REMOTE_DEFAULT_PORT;
  const displayHost = cleanHost || host.trim();
  const isBracketedIpv6 = displayHost.startsWith('[') && displayHost.endsWith(']');
  const colonCount = (displayHost.match(/:/g) ?? []).length;
  if (isBracketedIpv6) {
    return `${displayHost}:${safePort}`;
  }
  if (colonCount > 1) {
    return `[${displayHost}]:${safePort}`;
  }
  if (displayHost.includes(':')) {
    return displayHost;
  }
  return `${displayHost}:${safePort}`;
}

export function buildRemoteWsUrl(host: string, port: number, pin: string): string {
  const safePort = Number.isInteger(port) && port > 0 && port <= 65535 ? port : REMOTE_DEFAULT_PORT;
  const cleanPin = pin.replace(/[^0-9]/g, '').slice(0, 8);
  const normalized = normalizeRemoteHost(host);
  const hostWithPort = formatRemoteHostPort(normalized || host.trim(), safePort);
  return `ws://${hostWithPort}/ws?token=${encodeURIComponent(cleanPin)}`;
}

export function buildRemoteConnectionUrl(
  primaryHost: string,
  port: number,
  pin: string,
  fallbackHosts: readonly string[] = []
): string {
  const candidates = sanitizeRemoteHosts(fallbackHosts, primaryHost);
  const primary = candidates[0] ?? normalizeRemoteHost(primaryHost) ?? '127.0.0.1';
  const base = buildRemoteWsUrl(primary, port, pin);
  if (candidates.length <= 1) {
    return base;
  }
  return `${base}&hosts=${candidates.join(',')}`;
}

export function parseRemoteConnectionString(
  raw: string,
  fallbackPort = REMOTE_DEFAULT_PORT
): { host: string; hosts: string[]; port: number; pin: string } | null {
  const text = raw.trim();
  if (!text) return null;
  if (CONTROL_OR_SPACE_RE.test(text) || text.includes('\\')) return null;

  try {
    const normalized = /^(ws|http)s?:\/\//i.test(text) ? text : `ws://${text}`;
    // Reject any userinfo ('@') inside the authority section explicitly.
    const schemeEnd = normalized.indexOf('://');
    const afterScheme = schemeEnd >= 0 ? normalized.slice(schemeEnd + 3) : normalized;
    const authorityEnd = afterScheme.search(/[/?#]/);
    const authority = authorityEnd >= 0 ? afterScheme.slice(0, authorityEnd) : afterScheme;
    if (!authority || authority.includes('@')) return null;

    const url = new URL(normalized);
    if (!/^(ws|http)s?:$/i.test(url.protocol)) return null;
    if (url.username || url.password) return null;

    const primary = normalizeRemoteHost(url.hostname);
    if (!primary || isLinkLocalIpv4(primary)) return null;

    let port = fallbackPort;
    if (url.port) {
      const parsedPort = Number(url.port);
      if (!Number.isInteger(parsedPort) || parsedPort <= 0 || parsedPort > 65535) {
        return null;
      }
      port = parsedPort;
    }

    const pin = (url.searchParams.get('token') ?? url.searchParams.get('pin') ?? '')
      .replace(/[^0-9]/g, '')
      .slice(0, 8);

    const extraParam = url.searchParams.get('hosts') ?? '';
    const extraHosts = extraParam ? extraParam.split(',') : [];
    const hosts = sanitizeRemoteHosts(extraHosts, primary);
    if (hosts.length === 0) return null;

    return {
      host: hosts[0],
      hosts,
      port,
      pin,
    };
  } catch {
    return null;
  }
}

export function isValidRemotePreviewDataUrl(url: unknown): url is string {
  return (
    typeof url === 'string' &&
    url.length < 512_000 &&
    /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(url)
  );
}

export function computeRemoteDeckThumbSignature(decks: RemoteDeckSummary[]): string {
  return decks
    .map(
      (d) =>
        `${d.id}:${d.clips.map((c) => `${c.id}:${c.thumbnail ? c.thumbnail.length : 0}`).join(',')}`
    )
    .join('|');
}

export function omitRemoteThumbnails(snapshot: RemoteStateSnapshot): RemoteStateSnapshot {
  return {
    ...snapshot,
    decks: snapshot.decks.map((d) => ({
      ...d,
      clips: d.clips.map((c) => {
        if (!c.thumbnail) return c;
        const { thumbnail: _omit, ...rest } = c;
        return rest;
      }),
    })),
  };
}

export function reconcileOptimisticLayerOpacities(
  current: Record<string, number>,
  serverLayers: ReadonlyArray<{ id: string; opacity: number }>
): Record<string, number> {
  const keys = Object.keys(current);
  if (keys.length === 0) return current;
  const serverById = new Map<string, number>();
  for (const layer of serverLayers) {
    serverById.set(layer.id, layer.opacity);
  }
  let changed = false;
  const next: Record<string, number> = {};
  for (const layerId of keys) {
    const optimistic = current[layerId];
    const serverOpacity = serverById.get(layerId);
    if (serverOpacity === undefined || Math.abs(optimistic - serverOpacity) <= 1) {
      changed = true;
      continue;
    }
    next[layerId] = optimistic;
  }
  return changed ? next : current;
}
export function sanitizeDiagnosticText(text: string, secretPin?: string): string {
  let clean = text
    .replace(/([?&](?:token|pin)=)[^&\s)'"]+/gi, '$1[redacted]')
    .replace(/\s+/g, ' ')
    .trim();
  const normalizedPin = secretPin?.replace(/[^0-9]/g, '') ?? '';
  if (normalizedPin.length >= 4) {
    clean = clean.split(normalizedPin).join('[redacted]');
  }
  if (clean.length > 120) {
    clean = `${clean.slice(0, 117)}...`;
  }
  return clean;
}

export function formatRemoteDiagnosticLine(
  diag: RemoteDiagnosticsInfo,
  secretPin?: string
): string {
  const wsReasonRaw = diag.wsCloseReason || diag.wsError || '';
  const wsPart =
    typeof diag.wsCloseCode === 'number'
      ? wsReasonRaw
        ? `ws close ${diag.wsCloseCode} (${sanitizeDiagnosticText(wsReasonRaw, secretPin)})`
        : `ws close ${diag.wsCloseCode}`
      : wsReasonRaw
        ? `ws error (${sanitizeDiagnosticText(wsReasonRaw, secretPin)})`
        : 'ws close n/a';
  const pingPart = diag.pingError
    ? `ping: ${sanitizeDiagnosticText(diag.pingError, secretPin)}`
    : typeof diag.pingStatus === 'number'
      ? `ping: HTTP ${diag.pingStatus}`
      : 'ping: n/a';
  const originPart = `origin: ${sanitizeDiagnosticText(diag.origin || 'n/a', secretPin)}`;
  const httpCode =
    typeof diag.wsHttpStatus === 'number'
      ? diag.wsHttpStatus
      : typeof diag.pingStatus === 'number'
        ? diag.pingStatus
        : null;
  const httpPart = httpCode !== null ? `http: ${httpCode}` : 'http: n/a';
  return `Details: ${wsPart} · ${pingPart} · ${originPart} · ${httpPart}`;
}

export function formatRemoteUnreachableMessage(
  targetHostPort: string,
  timedOut: boolean,
  diag?: RemoteDiagnosticsInfo,
  secretPin?: string
): string {
  const hasFetchBlock =
    Boolean(diag?.pingError) &&
    !/abort|timeout/i.test(diag?.pingError ?? '') &&
    /failed to fetch|networkerror|load failed|cors|private/i.test(diag?.pingError ?? '');
  const prefix = timedOut
    ? `Timed out reaching VJexa Desktop at ${targetHostPort}.`
    : `Could not reach VJexa Desktop at ${targetHostPort}.`;
  let body: string;
  if (typeof diag?.pingStatus === 'number' && diag.pingStatus >= 400) {
    body = `VJexa Desktop at ${targetHostPort} responded to /ping with HTTP ${diag.pingStatus} instead of OK.`;
  } else if (hasFetchBlock) {
    body = `${prefix} The app WebView blocked or failed the local network request. If the phone browser test link works, make sure VJexa Desktop is updated and allows local network requests.`;
  } else {
    body = `${prefix} Check that both devices are on the same Wi-Fi, allow port in Windows Firewall (Private), and disable router AP/client isolation.`;
  }
  if (!diag) {
    return body;
  }
  return `${body}\n${formatRemoteDiagnosticLine(diag, secretPin)}`;
}

export interface InitialRemoteRetryInput {
  isReconnect: boolean;
  manualRetryCount: number;
  manualDisconnect: boolean;
  authRejected: boolean;
  hasPin: boolean;
  timedOut: boolean;
  wsCloseCode?: number | null;
  wsError?: string;
  wsHttpStatus?: number | null;
  pingError?: string;
  pingStatus?: number | null;
}

const REJECTED_HTTP_STATUSES: ReadonlySet<number> = new Set([401, 403, 429, 503]);

/**
 * Allows at most 1 automatic retry for user-initiated connects on transient Wi-Fi/timeout
 * failures, while strictly refusing retries on explicit HTTP rejections or manual cancel.
 */
export function shouldRetryInitialRemoteConnect(input: InitialRemoteRetryInput): boolean {
  if (
    input.isReconnect ||
    input.manualRetryCount >= REMOTE_INITIAL_RETRY_MAX ||
    input.manualDisconnect ||
    input.authRejected ||
    !input.hasPin
  ) {
    return false;
  }
  if (
    (typeof input.wsHttpStatus === 'number' && REJECTED_HTTP_STATUSES.has(input.wsHttpStatus)) ||
    (typeof input.pingStatus === 'number' && REJECTED_HTTP_STATUSES.has(input.pingStatus))
  ) {
    return false;
  }
  const combinedErr = `${input.wsError ?? ''} ${input.pingError ?? ''}`;
  const isTimeoutErr = /SocketTimeoutException|timeout|timed out/i.test(combinedErr);
  const isTransientClose = input.wsCloseCode === 1006;
  return input.timedOut || isTimeoutErr || isTransientClose;
}

export function formatRemoteRejectedMessage(
  targetHostPort: string,
  diag?: RemoteDiagnosticsInfo,
  secretPin?: string
): string {
  const base = `VJexa Desktop at ${targetHostPort} is reachable, but rejected the WebSocket connection. Check your 6-digit PIN, scan a fresh QR code, or wait briefly if rate-limited or at max connected remotes.`;
  if (!diag) {
    return base;
  }
  return `${base}\n${formatRemoteDiagnosticLine(diag, secretPin)}`;
}
