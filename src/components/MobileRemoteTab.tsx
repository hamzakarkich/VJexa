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
  REMOTE_DEFAULT_PORT,
  type RemoteServerStatus,
} from '../lib/remoteProtocol';

export function MobileRemoteTab() {
  const isTauri = isTauriRuntime();
  const [localError, setLocalError] = useState<string | null>(null);
  const [status, setStatus] = useState<RemoteServerStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [copiedPin, setCopiedPin] = useState(false);
  const autoStartedRef = useRef(false);
  const qrCanvasRef = useRef<HTMLCanvasElement | null>(null);

  const activeIp = status?.primaryIp ?? status?.hostIps?.[0] ?? '127.0.0.1';
  const orderedHostIps = status?.hostIps?.length
    ? [activeIp, ...status.hostIps.filter((ip) => ip !== activeIp)]
    : [activeIp];

  const activeWsUrl = status?.running
    ? buildRemoteConnectionUrl(activeIp, status.port, status.pin, orderedHostIps.slice(1))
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
      width: 220,
      margin: 2,
      color: {
        dark: '#0d0f12',
        light: '#edf0f3',
      },
    }).catch(() => {});
  }, [activeWsUrl, status?.running]);

  const copyPin = () => {
    if (!status?.pin) return;
    navigator.clipboard
      ?.writeText(status.pin)
      .then(() => {
        setCopiedPin(true);
        window.setTimeout(() => setCopiedPin(false), 1500);
      })
      .catch(() => {});
  };

  return (
    <div className="flex flex-col items-center justify-center gap-4 rounded-lg border border-vj-border bg-vj-canvas p-6">
      <div className="flex w-full items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <Smartphone className="h-4 w-4 text-vj-primary" />
          <h3 className="text-[13px] font-semibold text-vj-text">Mobile Remote</h3>
        </div>

        <div className="flex items-center gap-2">
          {status?.running && (
            <span className="flex items-center gap-1 font-mono text-[11px] text-vj-text-muted">
              <Wifi className="h-3.5 w-3.5 text-vj-primary" />
              {status.clientCount}
            </span>
          )}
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
      </div>

      {!isTauri ? (
        <div className="w-full rounded-md border border-vj-secondary-border bg-vj-secondary-soft px-3 py-2.5 text-center text-[11px] text-vj-secondary-pale">
          Available inside the VJexa Windows desktop app.
        </div>
      ) : (
        <>
          {status?.running ? (
            <div className="flex flex-col items-center gap-4 py-2">
              <div className="overflow-hidden rounded-xl border border-vj-border bg-[#edf0f3] p-2.5">
                <canvas ref={qrCanvasRef} width={220} height={220} className="block" />
              </div>

              <div className="flex flex-col items-center gap-1.5">
                <span className="text-[11px] uppercase tracking-wider text-vj-text-muted">
                  PIN
                </span>
                <button
                  type="button"
                  onClick={copyPin}
                  className="flex min-w-[180px] items-center justify-center gap-3 rounded-lg border border-vj-primary-border bg-vj-primary-soft px-5 py-2.5 font-mono text-[22px] font-semibold tracking-[0.28em] text-vj-primary-text cursor-pointer"
                >
                  <span>{status.pin}</span>
                  {copiedPin ? (
                    <Check className="h-4 w-4 text-vj-success-text" />
                  ) : (
                    <Copy className="h-4 w-4 opacity-70" />
                  )}
                </button>
              </div>

              <div className="flex items-center gap-2 pt-1">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleStart(status.port)}
                  className="vj-btn vj-btn-secondary h-8"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${busy ? 'animate-spin' : ''}`} />
                  <span>New PIN</span>
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleStop()}
                  className="vj-btn vj-btn-secondary h-8 text-vj-danger-text"
                >
                  <Square className="h-3.5 w-3.5" />
                  <span>Stop</span>
                </button>
              </div>
            </div>
          ) : (
            <div className="flex flex-col items-center gap-3 py-6">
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
