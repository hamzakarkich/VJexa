import { useCallback, useEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';
import {
  Check,
  Copy,
  ExternalLink,
  Play,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Square,
  Wifi,
} from 'lucide-react';
import {
  isTauriRuntime,
  nativeGetRemoteServerStatus,
  nativeStartRemoteServer,
  nativeStopRemoteServer,
} from '../lib/tauriBridge';
import {
  buildRemoteConnectionUrl,
  REMOTE_DEFAULT_PORT,
  type RemoteServerStatus,
} from '../lib/remoteProtocol';

const ANDROID_PLAY_STORE_URL =
  'https://play.google.com/store/apps/details?id=com.vjexa.app';

type CopiedField = 'pin' | 'url' | 'android' | string | null;

export function MobileRemoteTab() {
  const isTauri = isTauriRuntime();
  const [localError, setLocalError] = useState<string | null>(null);
  const [status, setStatus] = useState<RemoteServerStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [copiedField, setCopiedField] = useState<CopiedField>(null);
  const autoStartedRef = useRef(false);
  const copyTimerRef = useRef<number | null>(null);
  const qrCanvasRef = useRef<HTMLCanvasElement | null>(null);

  const activeIp = status?.primaryIp ?? status?.hostIps?.[0] ?? '127.0.0.1';
  const orderedHostIps = status?.hostIps?.length
    ? [activeIp, ...status.hostIps.filter((ip) => ip !== activeIp)]
    : [activeIp];
  const extraHostIps = orderedHostIps.slice(1);
  const displayPort = status?.port ?? REMOTE_DEFAULT_PORT;
  const displayServerAddress = `ws://${activeIp}:${displayPort}`;

  const activeWsUrl = status?.running
    ? buildRemoteConnectionUrl(activeIp, status.port, status.pin, extraHostIps)
    : null;

  const refreshStatus = useCallback(async () => {
    if (!isTauri) return null;
    const next = await nativeGetRemoteServerStatus();
    if (next) setStatus(next);
    return next;
  }, [isTauri]);

  const handleStart = useCallback(
    async (targetPort = REMOTE_DEFAULT_PORT) => {
      setLocalError(null);
      setBusy(true);
      try {
        const next = await nativeStartRemoteServer(targetPort);
        if (next) {
          setStatus(next);
          if (next.error) setLocalError(next.error);
        } else {
          setLocalError('Could not reach the desktop remote server service.');
        }
      } finally {
        setBusy(false);
      }
    },
    []
  );

  const handleStop = useCallback(async () => {
    setLocalError(null);
    setBusy(true);
    try {
      const next = await nativeStopRemoteServer();
      if (next) {
        setStatus(next);
        if (next.error) setLocalError(next.error);
      } else {
        setLocalError('Could not stop the remote server.');
      }
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!isTauri) return;
    let active = true;
    void refreshStatus().then((initial) => {
      if (!active || autoStartedRef.current) return;
      autoStartedRef.current = true;
      if (!initial?.running) {
        void handleStart(REMOTE_DEFAULT_PORT);
      }
    });
    const timer = window.setInterval(() => {
      void refreshStatus();
    }, 2500);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [isTauri, refreshStatus, handleStart]);

  useEffect(() => {
    const canvas = qrCanvasRef.current;
    if (!canvas || !status?.running || !activeWsUrl) return;
    QRCode.toCanvas(canvas, activeWsUrl, {
      width: 204,
      margin: 2,
      color: {
        dark: '#0d0f12',
        light: '#edf0f3',
      },
    }).catch(() => {});
  }, [activeWsUrl, status?.running]);

  const copyText = (field: CopiedField, text: string) => {
    if (!text) return;
    navigator.clipboard
      ?.writeText(text)
      .then(() => {
        setCopiedField(field);
        if (copyTimerRef.current !== null) {
          window.clearTimeout(copyTimerRef.current);
        }
        copyTimerRef.current = window.setTimeout(() => {
          setCopiedField(null);
          copyTimerRef.current = null;
        }, 1500);
      })
      .catch(() => {});
  };

  return (
    <div className="space-y-4 rounded-lg border border-vj-border bg-vj-canvas p-5">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-vj-border pb-3">
        <div className="flex items-center gap-2">
          <Smartphone className="h-4 w-4 text-vj-primary" />
          <h3 className="text-[13px] font-semibold text-vj-text">Mobile Remote</h3>
        </div>

        {!status?.running && (
          <div className="flex items-center gap-2">
            <span className="shrink-0 rounded-md border border-vj-border bg-vj-surface px-2 py-0.5 font-mono text-[10px] font-semibold uppercase text-vj-text-faint">
              Stopped
            </span>
          </div>
        )}
      </div>

      {!isTauri ? (
        <div className="w-full rounded-md border border-vj-secondary-border bg-vj-secondary-soft px-3 py-2.5 text-center text-[11px] text-vj-secondary-pale">
          Available inside the VJexa Windows desktop app.
        </div>
      ) : (
        <>
          {status?.running ? (
            <div className="grid grid-cols-1 gap-5 md:grid-cols-[auto_1fr]">
              {/* Left column: QR code, live status + device count, controls */}
              <div className="flex flex-col items-center gap-3 md:w-[228px]">
                <div className="overflow-hidden rounded-xl border border-vj-border bg-[#edf0f3] p-2.5 shadow-sm">
                  <canvas ref={qrCanvasRef} width={204} height={204} className="block" />
                </div>

                <div className="flex w-full items-center justify-center gap-2 text-[11px]">
                  <span className="rounded-md border border-vj-success-border bg-vj-success-soft px-2 py-0.5 font-mono text-[10px] font-semibold uppercase text-vj-success-text">
                    Running
                  </span>
                  <span className="flex items-center gap-1 font-mono text-vj-text-muted">
                    <Wifi className="h-3 w-3 text-vj-primary" />
                    {status.clientCount} connected
                  </span>
                </div>

                <div className="flex w-full items-center gap-2">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleStart(status.port)}
                    className="vj-btn vj-btn-secondary h-8 flex-1"
                  >
                    <RefreshCw className={`h-3.5 w-3.5 ${busy ? 'animate-spin' : ''}`} />
                    <span>New PIN</span>
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleStop()}
                    className="vj-btn vj-btn-secondary h-8 flex-1 text-vj-danger-text"
                  >
                    <Square className="h-3.5 w-3.5" />
                    <span>Stop</span>
                  </button>
                </div>
              </div>

              {/* Right column: PIN, Server Address, Quick Setup, Android App */}
              <div className="flex min-w-0 flex-col gap-3">
                {/* Copyable PIN */}
                <div className="rounded-lg border border-vj-border bg-vj-surface p-3">
                  <div className="mb-1.5 flex items-center justify-between gap-2">
                    <span className="text-[11px] font-medium uppercase tracking-wider text-vj-text-muted">
                      Pairing PIN
                    </span>
                    <span className="text-[10px] text-vj-text-faint">
                      {copiedField === 'pin' ? 'Copied' : 'Click to copy'}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => copyText('pin', status.pin)}
                    className="flex w-full items-center justify-between gap-3 rounded-md border border-vj-primary-border bg-vj-primary-soft px-3.5 py-2 font-mono text-[20px] font-semibold tracking-[0.26em] text-vj-primary-text transition-colors hover:brightness-110 cursor-pointer"
                  >
                    <span className="select-all">{status.pin}</span>
                    {copiedField === 'pin' ? (
                      <Check className="h-4 w-4 shrink-0 text-vj-success-text" />
                    ) : (
                      <Copy className="h-4 w-4 shrink-0 opacity-75" />
                    )}
                  </button>
                </div>

                {/* Copyable Server Address + extra adapters */}
                <div className="rounded-lg border border-vj-border bg-vj-surface p-3">
                  <div className="mb-1.5 flex items-center justify-between gap-2">
                    <span className="text-[11px] font-medium uppercase tracking-wider text-vj-text-muted">
                      Server Address
                    </span>
                    {extraHostIps.length > 0 && (
                      <span
                        title="Multiple network adapters detected. Choose the LAN IP on the same Wi-Fi as your phone."
                        className="text-[10px] text-vj-text-faint"
                      >
                        Pick Wi-Fi LAN IP
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-2">
                    <code className="min-w-0 flex-1 truncate rounded-md border border-vj-border bg-vj-canvas px-2.5 py-1.5 font-mono text-[11px] text-vj-text select-all">
                      {displayServerAddress}
                    </code>
                    <button
                      type="button"
                      onClick={() => copyText('url', displayServerAddress)}
                      className="vj-btn vj-btn-secondary h-7 shrink-0 px-2.5 text-[11px]"
                    >
                      {copiedField === 'url' ? (
                        <>
                          <Check className="h-3.5 w-3.5 text-vj-success-text" />
                          <span>Copied</span>
                        </>
                      ) : (
                        <>
                          <Copy className="h-3.5 w-3.5" />
                          <span>Copy</span>
                        </>
                      )}
                    </button>
                  </div>

                  {extraHostIps.length > 0 && (
                    <div className="mt-2 space-y-1.5 border-t border-vj-border/70 pt-2">
                      <p className="text-[10px] text-vj-text-muted">
                        Other detected network adapters (if the QR address does not connect, try your Wi-Fi LAN IP):
                      </p>
                      <div className="flex flex-wrap gap-1.5">
                        {extraHostIps.map((ip) => {
                          const altUrl = `ws://${ip}:${displayPort}`;
                          const isCopied = copiedField === altUrl;
                          return (
                            <button
                              key={ip}
                              type="button"
                              onClick={() => copyText(altUrl, altUrl)}
                              title={`Copy ${altUrl}`}
                              className="inline-flex items-center gap-1.5 rounded-md border border-vj-border bg-vj-canvas px-2 py-1 font-mono text-[10px] text-vj-text-secondary transition-colors hover:border-vj-border-strong hover:text-vj-text cursor-pointer"
                            >
                              <span>{altUrl}</span>
                              {isCopied ? (
                                <Check className="h-3 w-3 text-vj-success-text" />
                              ) : (
                                <Copy className="h-3 w-3 opacity-65" />
                              )}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>

                {/* Quick Setup 3-step guide */}
                <div className="rounded-lg border border-vj-border bg-vj-surface p-3">
                  <div className="mb-1.5 flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-wider text-vj-text-muted">
                    <ShieldCheck className="h-3.5 w-3.5 text-vj-primary" />
                    <span>Quick Setup</span>
                  </div>
                  <ol className="list-decimal space-y-1 pl-4 text-[11px] leading-relaxed text-vj-text-secondary">
                    <li>Connect your phone and PC to the same Wi-Fi network.</li>
                    <li>
                      Open the VJexa Remote app and scan the QR code (or enter IP + PIN manually).
                    </li>
                    <li>
                      If it fails to connect, allow port{' '}
                      <span className="font-mono text-vj-text">{displayPort}</span> in Windows
                      Firewall (<strong className="font-medium text-vj-text">Private networks</strong>
                      ) and ensure Wi-Fi profile is set to{' '}
                      <strong className="font-medium text-vj-text">Private</strong>.
                    </li>
                  </ol>
                </div>

                {/* Android App Card */}
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-vj-border bg-vj-surface p-3">
                  <div className="flex min-w-0 items-center gap-2.5">
                    <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-vj-primary-border bg-vj-primary-soft">
                      <Smartphone className="h-4 w-4 text-vj-primary" />
                    </div>
                    <div className="min-w-0">
                      <div className="text-[12px] font-medium text-vj-text">
                        Android App
                      </div>
                      <div className="truncate text-[10px] text-vj-text-muted">
                        VJexa Remote on Google Play
                      </div>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <a
                      href={ANDROID_PLAY_STORE_URL}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="vj-btn vj-btn-primary h-7 px-2.5 text-[11px] no-underline"
                    >
                      <ExternalLink className="h-3.5 w-3.5" />
                      <span>Google Play</span>
                    </a>
                    <button
                      type="button"
                      onClick={() => copyText('android', ANDROID_PLAY_STORE_URL)}
                      className="vj-btn vj-btn-secondary h-7 px-2.5 text-[11px]"
                    >
                      {copiedField === 'android' ? (
                        <>
                          <Check className="h-3.5 w-3.5 text-vj-success-text" />
                          <span>Copied</span>
                        </>
                      ) : (
                        <>
                          <Copy className="h-3.5 w-3.5" />
                          <span>Copy link</span>
                        </>
                      )}
                    </button>
                  </div>
                </div>
              </div>
            </div>
          ) : (
            <div className="flex flex-col items-center gap-3 py-8">
              <p className="text-[12px] text-vj-text-muted">
                Start the local remote server to pair your phone with VJexa.
              </p>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleStart(REMOTE_DEFAULT_PORT)}
                className="vj-btn vj-btn-primary h-9 px-5"
              >
                {busy ? (
                  <RefreshCw className="h-4 w-4 animate-spin" />
                ) : (
                  <Play className="h-4 w-4" />
                )}
                <span>Start Remote</span>
              </button>
            </div>
          )}

          {(localError || status?.error) && (
            <div
              role="alert"
              className="w-full rounded-md border border-vj-danger-border bg-vj-danger-soft px-3 py-2 text-center text-[11px] text-vj-danger-text"
            >
              {localError || status?.error}
            </div>
          )}
        </>
      )}
    </div>
  );
}
