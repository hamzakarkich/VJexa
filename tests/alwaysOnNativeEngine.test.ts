import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { classifyD3d11HealthStatus } from '../src/lib/d3d11Sync';

const root = resolve(process.cwd());
const read = (rel: string) => readFileSync(resolve(root, rel), 'utf8');

describe('Always-On Native D3D11 Engine (Phase 1 & Phase 2)', () => {
  const d3d11Backend = read('src-tauri/src/native_engine/d3d11_backend.rs');
  const modRs = read('src-tauri/src/native_engine/mod.rs');
  const libRs = read('src-tauri/src/lib.rs');
  const appTsx = read('src/App.tsx');
  const sceneCanvas = read('src/components/SceneCanvas.tsx');
  const webglCompositor = read('src/lib/webglCompositor.ts');
  const tauriBridge = read('src/lib/tauriBridge.ts');

  it('classifies parked Screen 2 with alive offscreen D3D11 engine as healthy', () => {
    expect(
      classifyD3d11HealthStatus({
        d3d11Compiled: true,
        deviceCreated: true,
        swapchainActive: true,
        outputHwndActive: false,
        offscreenActive: true,
        lastError: null,
      })
    ).toBe('healthy');

    expect(
      classifyD3d11HealthStatus({
        d3d11Compiled: true,
        deviceCreated: true,
        swapchainActive: false,
        outputHwndActive: false,
        offscreenActive: true,
        lastError: null,
      })
    ).toBe('healthy');

    expect(
      classifyD3d11HealthStatus({
        d3d11Compiled: true,
        deviceCreated: true,
        swapchainActive: false,
        outputHwndActive: false,
        offscreenActive: false,
        lastError: 'DXGI_ERROR_DEVICE_REMOVED',
      })
    ).toBe('fatal-device-loss');

    expect(
      classifyD3d11HealthStatus({
        d3d11Compiled: true,
        deviceCreated: true,
        swapchainActive: false,
        outputHwndActive: false,
        offscreenActive: false,
        lastError: null,
      })
    ).toBe('closed-externally');
  });

  it('parks Output Screen 2 in Rust without destroying live GPU resources or shaders', () => {
    expect(d3d11Backend).toContain('pub struct PreviewSurfaceRect');
    expect(d3d11Backend).toContain('pub fn should_render_tick(');
    expect(d3d11Backend).toContain('pub fn should_encode_preview_mirror(');
    expect(d3d11Backend).toContain('pub fn compute_aspect_fit_viewport(');
    expect(d3d11Backend).toContain('fn release_all_gpu_resources(');
    expect(d3d11Backend).toContain('fn attach_preview_surface(');
    expect(d3d11Backend).toContain('fn update_preview_surface_rect(');
    expect(d3d11Backend).toContain('fn release_preview_surface(');
    expect(d3d11Backend).toContain('offscreen_active: bool');
    expect(d3d11Backend).toContain('preview_surface_active: bool');
    expect(d3d11Backend).toContain('unsafe extern "system" fn preview_wnd_proc(');
    expect(d3d11Backend).toContain('lpfnWndProc: Some(preview_wnd_proc),');
    expect(d3d11Backend).not.toContain('lpfnWndProc: Some(DefWindowProcW)');
    expect(d3d11Backend).toContain('const ALLOW_CROSS_THREAD_PREVIEW_HWND: bool = false;');
    expect(d3d11Backend).toContain('if hwnd.is_some() || has_preview_hwnd {');
    expect(d3d11Backend).toContain('preview_surface_error: Option<String>');
    expect(libRs).toMatch(/fn native_renderer_attach_preview_surface\([\s\S]{0,600}Ok\(false\)/);

    const parkStart = d3d11Backend.indexOf('fn park_output_closed(');
    const parkEnd = d3d11Backend.indexOf('fn render_loop(', parkStart);
    expect(parkStart).toBeGreaterThan(-1);
    const parkBody = d3d11Backend.slice(parkStart, parkEnd > parkStart ? parkEnd : parkStart + 2500);
    expect(parkBody).not.toContain('release_all_gpu_resources');
    expect(parkBody).not.toContain('release_preview_surface');
    expect(parkBody).not.toContain('layer_textures.clear()');
    expect(parkBody).toContain('hide_parked_output');
  });

  it('exposes and registers all Phase 1 & Phase 2 Tauri commands and bridge helpers', () => {
    for (const cmd of [
      'native_renderer_ensure_engine',
      'native_renderer_attach_preview_surface',
      'native_renderer_update_preview_surface',
      'native_renderer_detach_preview_surface',
    ]) {
      expect(libRs).toContain(`fn ${cmd}(`);
      expect(libRs).toContain(`${cmd},`);
      expect(tauriBridge).toContain(`'${cmd}'`);
    }
    expect(modRs).toContain('pub fn ensure_native_engine(');
    expect(modRs).toContain('pub fn attach_preview_surface(');
    expect(modRs).toContain('pub fn update_preview_surface_rect(');
    expect(modRs).toContain('pub fn detach_preview_surface(');
  });

  it('eliminates WebView2 ping-pong when parking Output Screen 2 in App.tsx', () => {
    const closeStart = appTsx.indexOf('const performCloseOutput =');
    const closeEnd = appTsx.indexOf('const openOutput =', closeStart);
    expect(closeStart).toBeGreaterThan(-1);
    const closeBody = appTsx.slice(closeStart, closeEnd);
    expect(closeBody).toContain('const shouldParkOnly =');
    expect(closeBody).toContain('if (shouldParkOnly)');

    const parkBranch = closeBody.slice(
      closeBody.indexOf('if (shouldParkOnly)'),
      closeBody.indexOf('} else if (d3d11OutputActiveRef.current)')
    );
    expect(parkBranch).toContain('nativeRendererCloseOutput()');
    expect(parkBranch).not.toContain('nativeStopMultiLayers');
    expect(parkBranch).not.toContain("nativeSetPreferredMediaBackend('webview2-html5')");

    expect(appTsx).toContain('nativePreviewSurfaceActive={previewMirrorEligible}');
    expect(appTsx).toContain('overlayBlocked={previewOverlayBlocked}');
    expect(appTsx).toContain('nativeMirrorActive={previewMirrorEligible && !d3d11PreviewSurfaceHealthy}');
    expect(appTsx).toContain('const wasWarm = d3d11OutputActiveRef.current && !d3d11ImageFallbackRef.current;');
  });

  it('hides native preview child HWND when overlays block or document is hidden, with mirror fallback', () => {
    expect(sceneCanvas).toContain('nativeRendererAttachPreviewSurface');
    expect(sceneCanvas).toContain('nativeRendererUpdatePreviewSurface');
    expect(sceneCanvas).toContain('nativeRendererDetachPreviewSurface');
    expect(sceneCanvas).toContain('!overlayBlockedRef.current && !isDocHidden()');
    expect(sceneCanvas).toContain('ResizeObserver');
    expect(sceneCanvas).toContain('visibilitychange');
  });

  it('keeps RGB Split parity across d3d11Sync, Rust backend, and WebGL fallback diagnostics', () => {
    const d3d11Sync = read('src/lib/d3d11Sync.ts');
    expect(d3d11Sync).toContain('rgbSplit: Math.max(0, Math.min(1, finalRgbSplit / 100)) * 0.05');
    expect(webglCompositor).toContain(
      'Math.min(1, Math.max(0, (Number.isFinite(fx?.rgbSplit) ? fx!.rgbSplit! : 0) / 100)) * 0.05'
    );
    expect(webglCompositor).toContain('[WebGLCompositor] texture upload failed');
    expect(d3d11Backend).toContain('rgb_split');
  });
});
