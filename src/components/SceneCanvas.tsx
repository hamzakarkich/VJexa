import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import type { PlaybackEngine } from '../engine/PlaybackEngine';
import type { FitMode } from '../types';
import { createVsyncRenderScheduler } from '../lib/imageOutput';
import {
  resolvePreviewOutputMappingState,
  type OutputMappingConfig,
} from '../lib/outputMapping';
import {
  acceptMirrorFrame,
  createPreviewMirrorState,
  evaluateMirrorHealth,
  markMirrorDecodeError,
  setMirrorEnabled,
} from '../lib/previewMirror';
import {
  nativeRendererAttachPreviewSurface,
  nativeRendererDetachPreviewSurface,
  nativeRendererGetPreviewFrame,
  nativeRendererSetPreviewMirror,
  nativeRendererUpdatePreviewSurface,
  type PreviewSurfaceRectPayload,
} from '../lib/tauriBridge';
import { WebGLCompositor } from '../lib/webglCompositor';

interface SceneCanvasProps {
  engine: PlaybackEngine;
  width: number;
  height: number;
  fitMode: FitMode;
  previewFpsCap?: number;
  maxWidth?: number;
  maxHeight?: number;
  className?: string;
  /** Opt-in: mirror final composited D3D11 backbuffer frames into this Preview Monitor. */
  nativeMirrorActive?: boolean;
  nativeMirrorMaxWidth?: number;
  nativeMirrorMaxHeight?: number;
  nativeMirrorFpsCap?: number;
  onNativeMirrorHealthChange?: (healthy: boolean) => void;
  /** Phase 2: attach a zero-JPEG native DXGI child HWND preview surface inside this viewport. */
  nativePreviewSurfaceActive?: boolean;
  /** When true (modal/menu/dialog/blackout overlay open), hide child HWND to avoid Win32 airspace occlusion. */
  overlayBlocked?: boolean;
  onNativePreviewSurfaceHealthChange?: (healthy: boolean) => void;
  /** Optional live Output Mapping config for local WebGL/Canvas2D preview parity (skipped when native D3D11 owns viewport). */
  outputMapping?: OutputMappingConfig;
}

/**
 * Shared real-time compositor viewport driven by PlaybackEngine.
 *
 * - Coalesces all video frame callbacks into AT MOST one VSync-aligned render via
 *   `createVsyncRenderScheduler` (eliminating multi-video rVFC redraw storms).
 * - Uses the GPU `WebGLCompositor` when 2+ visible layers are active, with automatic
 *   transparent fallback to Canvas2D if WebGL is unavailable or context is lost.
 * - When `nativeMirrorActive` is true on Preview Monitor, displays throttled mirrored
 *   frames from the native D3D11 presenter so videos decode once instead of twice,
 *   automatically falling back to local WebGL/Canvas2D if frames stop arriving.
 * - Pauses completely while the window is hidden/minimized and honors `previewFpsCap`.
 */
export function SceneCanvas({
  engine,
  width,
  height,
  fitMode,
  previewFpsCap,
  maxWidth = 3840,
  maxHeight = 2160,
  className = '',
  nativeMirrorActive = false,
  nativeMirrorMaxWidth = 0,
  nativeMirrorMaxHeight = 0,
  nativeMirrorFpsCap = 0,
  onNativeMirrorHealthChange,
  nativePreviewSurfaceActive = false,
  overlayBlocked = false,
  onNativePreviewSurfaceHealthChange,
  outputMapping,
}: SceneCanvasProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvas2dRef = useRef<HTMLCanvasElement | null>(null);
  const canvasGlRef = useRef<HTMLCanvasElement | null>(null);
  const glCompositorRef = useRef<WebGLCompositor | null>(null);
  const glDisabledRef = useRef(false);
  const activeBackendRef = useRef<'webgl' | 'canvas2d'>('canvas2d');
  const [visibleBackend, setVisibleBackend] = useState<'webgl' | 'canvas2d'>('canvas2d');
  const scheduleDirtyRef = useRef<() => void>(() => {});
  const mirrorHealthCbRef = useRef(onNativeMirrorHealthChange);
  mirrorHealthCbRef.current = onNativeMirrorHealthChange;
  const mirrorStateRef = useRef(createPreviewMirrorState());
  const mirrorServingRef = useRef(false);
  const previewSurfaceHealthCbRef = useRef(onNativePreviewSurfaceHealthChange);
  previewSurfaceHealthCbRef.current = onNativePreviewSurfaceHealthChange;
  const previewSurfaceServingRef = useRef(false);
  const [nativeOwning, setNativeOwning] = useState(false);
  const [containerSize, setContainerSize] = useState<{ width: number; height: number }>({
    width: 0,
    height: 0,
  });
  const overlayBlockedRef = useRef(overlayBlocked);
  overlayBlockedRef.current = overlayBlocked;
  const lastPreviewRectSigRef = useRef('');
  const syncPreviewRectRef = useRef<(force?: boolean) => void>(() => {});

  const syncNativeOwning = () => {
    const owning = mirrorServingRef.current || previewSurfaceServingRef.current;
    setNativeOwning((prev) => (prev === owning ? prev : owning));
  };

  const safeW = Math.max(320, Math.min(Math.max(320, maxWidth), Math.round(width)));
  const safeH = Math.max(180, Math.min(Math.max(180, maxHeight), Math.round(height)));

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const measure = () => {
      const r = el.getBoundingClientRect();
      const nw = Math.round(r.width);
      const nh = Math.round(r.height);
      if (nw > 0 && nh > 0) {
        setContainerSize((prev) =>
          prev.width === nw && prev.height === nh ? prev : { width: nw, height: nh }
        );
      }
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    return () => {
      glCompositorRef.current?.dispose();
      glCompositorRef.current = null;
    };
  }, []);

  // Phase 2: Native DXGI child HWND preview surface (zero-JPEG, 60fps).
  // Automatically hides on overlayBlocked / document hidden and falls back cleanly
  // to Preview Mirror / local WebGL if attach fails or returns false.
  useEffect(() => {
    let active = true;
    let attached = false;
    let rafId: number | null = null;

    const notifySurfaceHealth = (healthy: boolean) => {
      if (previewSurfaceServingRef.current === healthy) return;
      previewSurfaceServingRef.current = healthy;
      syncNativeOwning();
      previewSurfaceHealthCbRef.current?.(healthy);
      if (!healthy && active) {
        scheduleDirtyRef.current();
      }
    };

    const isDocHidden = () =>
      typeof document !== 'undefined' && document.visibilityState === 'hidden';

    const computeRect = (): PreviewSurfaceRectPayload => {
      const el = containerRef.current;
      const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
      if (!el) {
        return { x: 0, y: 0, width: 0, height: 0, visible: false, dpi_scale: dpr };
      }
      const r = el.getBoundingClientRect();
      const rectW = Math.max(0, Math.round(r.width));
      const rectH = Math.max(0, Math.round(r.height));
      const visible = !overlayBlockedRef.current && !isDocHidden() && rectW >= 2 && rectH >= 2;
      return {
        x: Math.round(r.left),
        y: Math.round(r.top),
        width: rectW,
        height: rectH,
        visible,
        dpi_scale: dpr,
      };
    };

    const rectSig = (r: PreviewSurfaceRectPayload) =>
      `${r.x}|${r.y}|${r.width}|${r.height}|${r.visible ? 1 : 0}|${r.dpi_scale.toFixed(3)}`;

    const pushRect = (force = false) => {
      if (!active || !attached) return;
      const next = computeRect();
      const sig = rectSig(next);
      if (!force && sig === lastPreviewRectSigRef.current) return;
      lastPreviewRectSigRef.current = sig;
      void nativeRendererUpdatePreviewSurface(next).catch(() => {
        if (!active) return;
        attached = false;
        notifySurfaceHealth(false);
      });
    };

    const scheduleRectSync = (force = false) => {
      if (!active || !attached) return;
      if (force) {
        if (rafId !== null && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(rafId);
          rafId = null;
        }
        pushRect(true);
        return;
      }
      if (rafId !== null) return;
      if (typeof requestAnimationFrame === 'function') {
        rafId = requestAnimationFrame(() => {
          rafId = null;
          pushRect(false);
        });
      } else {
        pushRect(false);
      }
    };

    if (!nativePreviewSurfaceActive) {
      lastPreviewRectSigRef.current = '';
      syncPreviewRectRef.current = () => {};
      notifySurfaceHealth(false);
      void nativeRendererDetachPreviewSurface().catch(() => {});
      return;
    }

    syncPreviewRectRef.current = (force = false) => {
      scheduleRectSync(force);
    };

    const initialRect = computeRect();
    lastPreviewRectSigRef.current = rectSig(initialRect);

    let observer: ResizeObserver | null = null;
    const onResizeOrScroll = () => scheduleRectSync(false);
    const onVisibility = () => scheduleRectSync(true);

    void nativeRendererAttachPreviewSurface(initialRect)
      .then((ok) => {
        if (!active) {
          if (ok) {
            void nativeRendererDetachPreviewSurface().catch(() => {});
          }
          return;
        }
        if (!ok) {
          attached = false;
          syncPreviewRectRef.current = () => {};
          notifySurfaceHealth(false);
          return;
        }
        attached = true;
        notifySurfaceHealth(true);
        // Sync latest bounds immediately in case layout/overlay changed while attach was in flight.
        scheduleRectSync(true);
        if (typeof ResizeObserver !== 'undefined' && containerRef.current) {
          observer = new ResizeObserver(() => scheduleRectSync(false));
          observer.observe(containerRef.current);
        }
        if (typeof window !== 'undefined') {
          window.addEventListener('resize', onResizeOrScroll, { passive: true });
          window.addEventListener('scroll', onResizeOrScroll, { passive: true, capture: true });
        }
        if (typeof document !== 'undefined') {
          document.addEventListener('visibilitychange', onVisibility);
        }
      })
      .catch(() => {
        if (!active) return;
        attached = false;
        syncPreviewRectRef.current = () => {};
        notifySurfaceHealth(false);
      });

    return () => {
      active = false;
      syncPreviewRectRef.current = () => {};
      if (rafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId);
      }
      observer?.disconnect();
      if (typeof window !== 'undefined') {
        window.removeEventListener('resize', onResizeOrScroll);
        window.removeEventListener('scroll', onResizeOrScroll, true);
      }
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibility);
      }
      lastPreviewRectSigRef.current = '';
      if (attached) {
        attached = false;
        void nativeRendererDetachPreviewSurface().catch(() => {});
      }
      if (previewSurfaceServingRef.current) {
        previewSurfaceServingRef.current = false;
        syncNativeOwning();
        previewSurfaceHealthCbRef.current?.(false);
      }
    };
  }, [nativePreviewSurfaceActive]);

  // Immediately hide/restore the native child HWND whenever modal/menu/blackout overlays toggle.
  useEffect(() => {
    overlayBlockedRef.current = overlayBlocked;
    if (previewSurfaceServingRef.current) {
      syncPreviewRectRef.current(true);
    } else if (!overlayBlocked && !mirrorServingRef.current) {
      scheduleDirtyRef.current();
    }
  }, [overlayBlocked]);

  useEffect(() => {
    let active = true;
    let pollTimer: number | null = null;
    let inFlight = false;
    let decodeSeq = 0;

    const notifyHealth = (healthy: boolean) => {
      if (mirrorServingRef.current === healthy) return;
      mirrorServingRef.current = healthy;
      syncNativeOwning();
      mirrorHealthCbRef.current?.(healthy);
      if (!healthy && active) {
        scheduleDirtyRef.current();
      }
    };

    if (!nativeMirrorActive) {
      mirrorStateRef.current = setMirrorEnabled(mirrorStateRef.current, false, Date.now());
      notifyHealth(false);
      void nativeRendererSetPreviewMirror(false);
      return;
    }

    const nowInit = Date.now();
    mirrorStateRef.current = setMirrorEnabled(mirrorStateRef.current, true, nowInit);
    void nativeRendererSetPreviewMirror(
      true,
      nativeMirrorMaxWidth,
      nativeMirrorMaxHeight,
      nativeMirrorFpsCap
    );

    const drawMirroredDataUrl = (dataUrl: string, seq: number, frameW: number, frameH: number) => {
      if (typeof Image === 'undefined') return;
      const img = new Image();
      img.decoding = 'async';
      img.onload = () => {
        if (!active || !mirrorStateRef.current.enabled || seq < decodeSeq) return;
        decodeSeq = seq;
        const c2d = canvas2dRef.current;
        if (!c2d) return;
        const ctx = c2d.getContext('2d');
        if (!ctx) return;
        if (activeBackendRef.current !== 'canvas2d') {
          activeBackendRef.current = 'canvas2d';
          setVisibleBackend('canvas2d');
        }
        const cw = c2d.width;
        const ch = c2d.height;
        ctx.fillStyle = '#000000';
        ctx.fillRect(0, 0, cw, ch);
        const srcW = frameW > 0 ? frameW : img.naturalWidth || cw;
        const srcH = frameH > 0 ? frameH : img.naturalHeight || ch;
        const scale = Math.min(cw / srcW, ch / srcH);
        const dw = Math.round(srcW * scale);
        const dh = Math.round(srcH * scale);
        const dx = Math.floor((cw - dw) / 2);
        const dy = Math.floor((ch - dh) / 2);
        ctx.drawImage(img, dx, dy, dw, dh);
      };
      img.onerror = () => {
        if (!active || !mirrorStateRef.current.enabled || seq < decodeSeq) return;
        mirrorStateRef.current = markMirrorDecodeError(mirrorStateRef.current);
        notifyHealth(false);
      };
      img.src = dataUrl;
    };

    const pollIntervalMs =
      nativeMirrorFpsCap > 0
        ? Math.max(33, Math.round(1000 / Math.min(30, nativeMirrorFpsCap)))
        : 50;

    const tick = async () => {
      if (!active) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        return;
      }
      if (inFlight) return;
      inFlight = true;
      try {
        const frame = await nativeRendererGetPreviewFrame(mirrorStateRef.current.lastSeq);
        if (!active) return;
        const now = Date.now();
        const accepted = acceptMirrorFrame(mirrorStateRef.current, frame, now);
        mirrorStateRef.current = accepted.state;
        if (accepted.accepted && frame) {
          drawMirroredDataUrl(frame.data_url, frame.seq, frame.width, frame.height);
        }
        const checked = evaluateMirrorHealth(
          mirrorStateRef.current,
          now,
          engine.hasActiveMotion()
        );
        mirrorStateRef.current = checked.state;
        notifyHealth(checked.useMirror);
      } finally {
        inFlight = false;
      }
    };

    void tick();
    pollTimer = window.setInterval(() => {
      void tick();
    }, pollIntervalMs);

    return () => {
      active = false;
      if (pollTimer !== null) {
        window.clearInterval(pollTimer);
      }
      mirrorStateRef.current = setMirrorEnabled(mirrorStateRef.current, false, Date.now());
      if (mirrorServingRef.current) {
        mirrorServingRef.current = false;
        syncNativeOwning();
        mirrorHealthCbRef.current?.(false);
      }
      void nativeRendererSetPreviewMirror(false);
    };
  }, [
    nativeMirrorActive,
    nativeMirrorMaxWidth,
    nativeMirrorMaxHeight,
    nativeMirrorFpsCap,
    engine,
  ]);

  useEffect(() => {
    let active = true;
    let lastVisualSig = '';

    const isHidden = () =>
      typeof document !== 'undefined' && document.visibilityState === 'hidden';

    const minIntervalMs =
      typeof previewFpsCap === 'number' && Number.isFinite(previewFpsCap) && previewFpsCap > 0
        ? Math.round(1000 / previewFpsCap)
        : 0;

    const setVisibleCanvas = (backend: 'webgl' | 'canvas2d') => {
      if (activeBackendRef.current === backend) return;
      activeBackendRef.current = backend;
      setVisibleBackend(backend);
    };

    const ensureWebGL = (): WebGLCompositor | null => {
      if (glDisabledRef.current) return null;
      const cgl = canvasGlRef.current;
      if (!cgl) return null;
      if (!glCompositorRef.current) {
        const comp = new WebGLCompositor(cgl, {
          onContextLost: () => {
            setVisibleCanvas('canvas2d');
            scheduleDirtyRef.current();
          },
          onContextRestored: () => {
            glDisabledRef.current = false;
            scheduleDirtyRef.current();
          },
        });
        if (!comp.isAvailable()) {
          comp.dispose();
          glDisabledRef.current = true;
          return null;
        }
        glCompositorRef.current = comp;
      }
      return glCompositorRef.current.isAvailable() ? glCompositorRef.current : null;
    };

    const isNativeSurfaceOwning = () =>
      mirrorServingRef.current || previewSurfaceServingRef.current;

    const renderFrame = () => {
      if (!active || isHidden()) return;
      // Skip redundant local WebGL/Canvas2D compositing while healthy D3D11 native surface or mirror owns the viewport.
      if (isNativeSurfaceOwning() || overlayBlockedRef.current) {
        return;
      }
      const c2d = canvas2dRef.current;
      let renderedWithGl = false;

      if (engine.shouldUseWebGL(safeW, safeH, fitMode)) {
        const glComp = ensureWebGL();
        if (glComp) {
          renderedWithGl = engine.renderWithWebGL(glComp, safeW, safeH, { fitMode });
        }
      }

      if (renderedWithGl) {
        setVisibleCanvas('webgl');
      } else {
        setVisibleCanvas('canvas2d');
        if (c2d) {
          engine.renderToCanvas(c2d, { fitMode });
        }
      }

      lastVisualSig = engine.getVisualSignature();

      if (!engine.hasActiveMotion()) {
        return;
      }
      const targets = engine.getVideoFrameSyncTargets();
      if (targets && targets.length > 0) {
        scheduler.attachVideos(targets);
      } else {
        scheduler.markDirty();
      }
    };

    const scheduler = createVsyncRenderScheduler({
      onRender: renderFrame,
      minIntervalMs,
      isHidden,
    });

    const onEngineUpdate = () => {
      if (!active || isHidden() || isNativeSurfaceOwning() || overlayBlockedRef.current) return;
      if (!engine.hasActiveMotion()) {
        const nextSig = engine.getVisualSignature();
        if (nextSig === lastVisualSig) {
          return;
        }
      }
      scheduler.markDirty();
    };

    const onVisibilityChange = () => {
      if (!active) return;
      if (isHidden()) {
        scheduler.cancel();
      } else if (!isNativeSurfaceOwning() && !overlayBlockedRef.current) {
        scheduler.markDirty();
      }
    };

    scheduleDirtyRef.current = () => {
      if (!active || isHidden() || isNativeSurfaceOwning() || overlayBlockedRef.current) return;
      scheduler.markDirty();
    };

    // Initial paint + subscribe for state changes and visibility pauses
    if (!isHidden() && !isNativeSurfaceOwning() && !overlayBlockedRef.current) {
      scheduler.markDirty();
    }
    const unsub = engine.subscribe(onEngineUpdate);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }

    return () => {
      active = false;
      scheduleDirtyRef.current = () => {};
      unsub();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
      scheduler.dispose();
    };
  }, [engine, fitMode, safeW, safeH, previewFpsCap]);

  const mappingW = containerSize.width > 0 ? containerSize.width : safeW;
  const mappingH = containerSize.height > 0 ? containerSize.height : safeH;
  const mappingState = useMemo(
    () => resolvePreviewOutputMappingState(outputMapping, mappingW, mappingH, nativeOwning),
    [outputMapping, mappingW, mappingH, nativeOwning]
  );

  const mappingWrapperStyle: CSSProperties | undefined =
    mappingState.mappingTransform || mappingState.softEdgeMask
      ? {
          ...(mappingState.mappingTransform
            ? {
                transform: mappingState.mappingTransform,
                transformOrigin: '0 0',
                willChange: 'transform',
              }
            : {}),
          ...(mappingState.softEdgeMask
            ? {
                maskImage: mappingState.softEdgeMask,
                WebkitMaskImage: mappingState.softEdgeMask,
                maskComposite:
                  mappingState.softEdgeMask.includes('to bottom') &&
                  mappingState.softEdgeMask.includes('to right')
                    ? 'intersect'
                    : undefined,
                WebkitMaskComposite:
                  mappingState.softEdgeMask.includes('to bottom') &&
                  mappingState.softEdgeMask.includes('to right')
                    ? 'source-in'
                    : undefined,
              }
            : {}),
        }
      : undefined;

  return (
    <div ref={containerRef} className={`relative bg-black overflow-hidden ${className}`}>
      <div
        data-preview-mapping-active={mappingState.applyCssMapping ? 'true' : 'false'}
        className="relative flex h-full w-full items-center justify-center"
        style={mappingWrapperStyle}
      >
        <canvas
          ref={canvas2dRef}
          width={safeW}
          height={safeH}
          aria-label="Compositor output canvas"
          className="block h-full w-full bg-black object-contain"
          style={{ display: visibleBackend === 'canvas2d' ? 'block' : 'none' }}
        />
        <canvas
          ref={canvasGlRef}
          width={safeW}
          height={safeH}
          aria-label="WebGL GPU compositor output canvas"
          className="block h-full w-full bg-black object-contain"
          style={{ display: visibleBackend === 'webgl' ? 'block' : 'none' }}
        />
        {mappingState.showTestPattern && (
          <svg
            aria-hidden="true"
            data-preview-test-pattern="true"
            viewBox="0 0 1000 1000"
            preserveAspectRatio="none"
            className="pointer-events-none absolute inset-0 z-[5] h-full w-full"
          >
            <rect x="0" y="0" width="1000" height="1000" fill="rgba(21, 23, 27, 0.35)" />
            {[1, 2, 3, 4, 5, 6, 7].map((i) => {
              const p = i * 125;
              return (
                <g key={i} stroke="rgba(255,255,255,0.28)" strokeWidth="2">
                  <line x1={p} y1="0" x2={p} y2="1000" />
                  <line x1="0" y1={p} x2="1000" y2={p} />
                </g>
              );
            })}
            <line x1="500" y1="0" x2="500" y2="1000" stroke="#2fc4d9" strokeWidth="4" />
            <line x1="0" y1="500" x2="1000" y2="500" stroke="#2fc4d9" strokeWidth="4" />
            <line x1="0" y1="0" x2="1000" y2="1000" stroke="#f0a43a" strokeWidth="3" />
            <line x1="1000" y1="0" x2="0" y2="1000" stroke="#f0a43a" strokeWidth="3" />
            <rect x="2" y="2" width="996" height="996" fill="none" stroke="#f0a43a" strokeWidth="4" />
            <circle cx="500" cy="500" r="180" fill="none" stroke="#ffffff" strokeWidth="4" />
          </svg>
        )}
        {mappingState.activeSlices && mappingState.activeSlices.length > 1 && (
          <svg
            aria-hidden="true"
            data-preview-slice-guides="true"
            viewBox="0 0 1000 1000"
            preserveAspectRatio="none"
            className="pointer-events-none absolute inset-0 z-[4] h-full w-full"
          >
            {mappingState.activeSlices.map((s) => {
              const pts = [s.topLeft, s.topRight, s.bottomRight, s.bottomLeft]
                .map((p) => `${(p.x * 1000).toFixed(1)},${(p.y * 1000).toFixed(1)}`)
                .join(' ');
              return (
                <polygon
                  key={s.id}
                  points={pts}
                  fill="none"
                  stroke="#2fc4d9"
                  strokeWidth="3"
                  strokeDasharray="10 6"
                  opacity="0.85"
                />
              );
            })}
          </svg>
        )}
      </div>
    </div>
  );
}

