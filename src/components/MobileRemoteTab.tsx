import { useCallback, useEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';
import { Check, Copy, Play, RefreshCw, Smartphone, Square, Wifi } from 'lucide-react';
import {
  isTauriRuntime,
  nativeGetRemoteServerStatus,
  nativeStartRemoteServer,
  nativeStopRemoteServer,
} from '../lib/tauriBridge';
import {
  buildRemoteConnectionUrl,
  classifyLanHostKind,
  REMOTE_DEFAULT_PORT,
  type LanHostKind,
  type RemoteServerStatus,
} from '../lib/remoteProtocol';

function formatHostKindLabel(kind: LanHostKind): string {
  if (kind === 'lan') return 'Wi-Fi / LAN';
  if (kind === 'hotspot') return 'Hotspot';
  return 'Other';
}

export function MobileRemoteTab() {
  const isTauri = isTauriRuntime();
  const [port, setPort] = useState(REMOTE_DEFAULT_PORT);
  const [portInput, setPortInput] = useState(String(REMOTE_DEFAULT_PORT));
  const [localError, setLocalError] = useState<string | null>(null);
  const [status, setStatus] = useState<RemoteServerStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [selectedIp, setSelectedIp] = useState<string | null>(null);
  const [copiedField, setCopiedField] = useState<'url' | 'pin' | 'firewall' | null>(null);
  const qrCanvasRef = useRef<HTMLCanvasElement | null>(null);

  const activeIp =
    selectedIp && status?.hostIps?.includes(selectedIp)
      ? selectedIp
      : (status?.primaryIp ?? status?.hostIps?.[0] ?? '127.0.0.1');

  const orderedHostIps = status?.hostIps?.length
    ? [activeIp, ...status.hostIps.filter((ip) => ip !== activeIp)]
    : [activeIp];

  const activeWsUrl = status?.running
    ? buildRemoteConnectionUrl(activeIp, status.port, status.pin, orderedHostIps.slice(1))
    : null;

  const refreshStatus = useCallback(async () => {
    if (!isTauri) return;
    const next = await nativeGetRemoteServerStatus();
    if (next) setStatus(next);
  }, [isTauri]);

  useEffect(() => {
    refreshStatus();
    const timer = isTauri ? window.setInterval(refreshStatus, 2500) : null;
    return () => {
      if (timer) window.clearInterval(timer);
    };
  }, [isTauri, refreshStatus]);

  useEffect(() => {
    const canvas = qrCanvasRef.current;
    if (!canvas || !status?.running || !activeWsUrl) return;
    QRCode.toCanvas(canvas, activeWsUrl, {
      width: 176,
      margin: 2,
      color: {
        dark: '#0d0f12',
        light: '#edf0f3',
      },
    }).catch(() => {});
  }, [activeWsUrl, status?.running]);

  const handleStart = async () => {
    setLocalError(null);
    const parsed = Number(portInput.trim());
    if (!Number.isInteger(parsed) || parsed < 1024 || parsed > 65535) {
      setLocalError('Enter a valid TCP port between 1024 and 65535.');
      return;
    }
    setPort(parsed);
    setBusy(true);
    try {
      const next = await nativeStartRemoteServer(parsed);
      if (next) {
        setStatus(next);
        if (next.error) setLocalError(next.error);
      } else {
        setLocalError('Could not reach the desktop remote server service.');
      }
    } finally {
      setBusy(false);
    }
  };

  const handleStop = async () => {
    setLocalError(null);
    setBusy(true);
    try {
      const next = await nativeStopRemoteServer();
      if (next) {
        setStatus(next);
        if (next.error) setLocalError(next.error);
      } else {
        setLocalError('Could not stop the remote server (desktop IPC unavailable).');
      }
    } finally {
      setBusy(false);
    }
  };

  const handleRestart = async () => {
    if (!status?.running) return;
    setLocalError(null);
    setBusy(true);
    try {
      const next = await nativeStartRemoteServer(status.port);
      if (next) {
        setStatus(next);
        setSelectedIp(next.primaryIp ?? next.hostIps[0] ?? null);
        if (next.error) setLocalError(next.error);
      } else {
        setLocalError('Could not restart the remote server.');
      }
    } finally {
      setBusy(false);
    }
  };

  const copyText = (value: string, field: 'url' | 'pin' | 'firewall') => {
    navigator.clipboard?.writeText(value).then(() => {
      setCopiedField(field);
      window.setTimeout(() => {
        setCopiedField((curr) => (curr === field ? null : curr));
      }, 1500);
    }).catch(() => {});
  };

  return (
    <div className="space-y-4">
      <div className="rounded-lg border border-vj-border bg-vj-canvas p-4 space-y-3">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-vj-primary-border bg-vj-primary-soft text-vj-primary">
              <Smartphone className="h-4.5 w-4.5" />
            </div>
            <div>
              <h3 className="text-[13px] font-semibold text-vj-text">
                VJexa Mobile Remote (Wi-Fi / USB)
              </h3>
              <p className="text-[11px] text-vj-text-muted">
                Control decks, layers, blackout, flash, and master sliders from the VJexa Android APK.
              </p>
            </div>
          </div>

          <span
            className={`shrink-0 rounded-md border px-2 py-0.5 font-mono text-[10px] font-semibold uppercase ${
              status?.running
                ? 'border-vj-success-border bg-vj-success-soft text-vj-success-text'
                : 'border-vj-border bg-vj-surface text-vj-text-faint'
            }`}
          >
            {status?.running ? 'Running' : 'Stopped'}
          </span>
        </div>

        {!isTauri ? (
          <div className="rounded-md border border-vj-secondary-border bg-vj-secondary-soft px-3 py-2.5 text-[11px] leading-relaxed text-vj-secondary-pale">
            The local WebSocket server runs inside the VJexa Windows desktop app. You can preview the vertical mobile layout right now by opening{' '}
            <code className="font-mono text-vj-secondary-text">/?mobile=1</code>.
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-2.5 pt-1">
            <label className="flex items-center gap-2 text-[12px] text-vj-text-secondary">
              <span>Port</span>
              <input
                type="number"
                min={1024}
                max={65535}
                disabled={status?.running || busy}
                value={status?.running ? String(status.port) : portInput}
                onChange={(e) => {
                  const raw = e.target.value;
                  setPortInput(raw);
                  const n = Number(raw);
                  if (Number.isInteger(n) && n >= 1024 && n <= 65535) {
                    setPort(n);
                  }
                  if (localError) setLocalError(null);
                }}
                onBlur={() => {
                  const n = Number(portInput.trim());
                  if (!Number.isInteger(n) || n < 1024 || n > 65535) {
                    setPortInput(String(port));
                  }
                }}
                className="vj-input h-8 w-24 font-mono text-[12px]"
              />
            </label>

            {status?.running ? (
              <>
                <button
                  type="button"
                  disabled={busy}
                  onClick={handleRestart}
                  title="Re-scan network adapters after turning on Hotspot or USB Tethering (generates a fresh PIN/QR)"
                  className="vj-btn vj-btn-secondary h-8"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${busy ? 'animate-spin' : ''}`} />
                  <span>Refresh IPs (Restart)</span>
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={handleStop}
                  className="vj-btn vj-btn-secondary h-8 text-vj-danger-text"
                >
                  <Square className="h-3.5 w-3.5" />
                  <span>Stop Server</span>
                </button>
              </>
            ) : (
              <button
                type="button"
                disabled={busy}
                onClick={handleStart}
                className="vj-btn vj-btn-primary h-8"
              >
                {busy ? (
                  <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Play className="h-3.5 w-3.5" />
                )}
                <span>Start Server</span>
              </button>
            )}

            {status?.running && (
              <span className="ml-auto flex items-center gap-1.5 font-mono text-[11px] text-vj-text-muted">
                <Wifi className="h-3.5 w-3.5 text-vj-primary" />
                {status.clientCount} connected
              </span>
            )}
          </div>
        )}

        {(localError || status?.error) && (
          <div role="alert" className="rounded-md border border-vj-danger-border bg-vj-danger-soft px-3 py-2 text-[11px] text-vj-danger-text">
            {localError || status?.error}
          </div>
        )}
      </div>

      {status?.running && (
        <div className="grid grid-cols-1 gap-4 rounded-lg border border-vj-border bg-vj-canvas p-4 sm:grid-cols-[auto_1fr] sm:items-center">
          <div className="mx-auto overflow-hidden rounded-lg border border-vj-border bg-[#edf0f3] p-2">
            <canvas ref={qrCanvasRef} width={176} height={176} className="block" />
          </div>

          <div className="space-y-3 min-w-0">
            <div>
              <div className="mb-1 text-[11px] text-vj-text-muted">Connection URL (QR payload)</div>
              <div className="flex items-center gap-2">
                <code className="flex-1 truncate rounded-md border border-vj-border bg-vj-surface px-2.5 py-1.5 font-mono text-[11px] text-vj-primary-text">
                  {activeWsUrl}
                </code>
                <button
                  type="button"
                  onClick={() => copyText(activeWsUrl ?? '', 'url')}
                  className="vj-btn vj-btn-secondary vj-btn-sm"
                >
                  {copiedField === 'url' ? (
                    <Check className="h-3.5 w-3.5 text-vj-success-text" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" />
                  )}
                  <span>{copiedField === 'url' ? 'Copied' : 'Copy'}</span>
                </button>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <div className="mb-1 text-[11px] text-vj-text-muted">
                  Desktop IP{status.hostIps.length > 1 ? ` (${status.hostIps.length} in QR)` : ''}
                </div>
                {status.hostIps.length > 1 ? (
                  <select
                    aria-label="Desktop LAN IP"
                    value={activeIp}
                    onChange={(e) => setSelectedIp(e.target.value)}
                    className="vj-select h-8 font-mono text-[12px]"
                  >
                    {status.hostIps.map((ip) => (
                      <option key={ip} value={ip}>
                        {ip} — {formatHostKindLabel(classifyLanHostKind(ip))}
                      </option>
                    ))}
                  </select>
                ) : (
                  <div className="truncate rounded-md border border-vj-border bg-vj-surface px-2.5 py-1.5 font-mono text-[12px] text-vj-text">
                    {activeIp} · {formatHostKindLabel(classifyLanHostKind(activeIp))}
                  </div>
                )}
              </div>
              <div>
                <div className="mb-1 text-[11px] text-vj-text-muted">Session PIN</div>
                <button
                  type="button"
                  onClick={() => copyText(status.pin, 'pin')}
                  className="flex w-full items-center justify-between rounded-md border border-vj-primary-border bg-vj-primary-soft px-2.5 py-1.5 font-mono text-[13px] font-semibold tracking-widest text-vj-primary-text cursor-pointer"
                >
                  <span>{status.pin}</span>
                  {copiedField === 'pin' ? (
                    <Check className="h-3.5 w-3.5 text-vj-success-text" />
                  ) : (
                    <Copy className="h-3.5 w-3.5 opacity-70" />
                  )}
                </button>
              </div>
            </div>

            <div className="grid grid-cols-3 gap-1.5 text-[10px] leading-tight">
              <div className="rounded-md border border-vj-border bg-vj-surface px-2 py-1.5">
                <div className="font-semibold text-vj-text-secondary">1. Same Wi-Fi</div>
                <div className="text-vj-text-muted">Auto-tries LAN first</div>
              </div>
              <div className="rounded-md border border-vj-border bg-vj-surface px-2 py-1.5">
                <div className="font-semibold text-vj-text-secondary">2. Mobile Hotspot</div>
                <div className="text-vj-text-muted">No router isolation</div>
              </div>
              <div className="rounded-md border border-vj-border bg-vj-surface px-2 py-1.5">
                <div className="font-semibold text-vj-text-secondary">3. USB Tethering</div>
                <div className="text-vj-text-muted">0 lag direct link</div>
              </div>
            </div>

            <div className="space-y-2 rounded-md border border-vj-border bg-vj-surface p-2.5 text-[11px] leading-relaxed text-vj-text-muted">
              <p>
                After turning on Hotspot or USB Tethering, click <strong className="font-semibold text-vj-text-secondary">Refresh IPs (Restart)</strong> and scan the new QR code. When prompted by Windows Firewall, allow VJexa on Private Networks.
              </p>
              <div className="flex items-center gap-2">
                <code className="flex-1 truncate rounded border border-vj-border bg-vj-canvas px-2 py-1 font-mono text-[10px] text-vj-text-secondary">
                  {`netsh advfirewall firewall add rule name="VJexa Remote" dir=in action=allow protocol=TCP localport=${status.port}`}
                </code>
                <button
                  type="button"
                  onClick={() =>
                    copyText(
                      `netsh advfirewall firewall add rule name="VJexa Remote" dir=in action=allow protocol=TCP localport=${status.port}`,
                      'firewall'
                    )
                  }
                  className="vj-btn vj-btn-secondary vj-btn-sm shrink-0"
                >
                  {copiedField === 'firewall' ? (
                    <Check className="h-3 w-3 text-vj-success-text" />
                  ) : (
                    <Copy className="h-3 w-3" />
                  )}
                  <span>{copiedField === 'firewall' ? 'Copied' : 'Firewall Cmd'}</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
