import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

const mockTauriCheck = vi.fn();
const mockTauriRelaunch = vi.fn();

vi.mock('@tauri-apps/plugin-updater', () => ({
  check: (...args: unknown[]) => mockTauriCheck(...args),
}));

vi.mock('@tauri-apps/plugin-process', () => ({
  relaunch: (...args: unknown[]) => mockTauriRelaunch(...args),
}));

import {
  compareSemver,
  dismissAnnouncementId,
  extractAnnouncementTargetVersion,
  filterActiveAnnouncements,
  isAllowedUpdateManifestUrl,
  isSafeHttpsUrl,
  loadDismissedAnnouncements,
  parseSemver,
  validateRemoteConfig,
} from '../src/lib/remoteConfig';
import {
  applyUpdatePolicy,
  checkForUpdates,
  downloadAndInstallUpdate,
  isUpdateSnoozed,
  loadUpdatePreferences,
  saveUpdatePreferences,
  snoozeUpdateVersion,
} from '../src/lib/updater';
import { APP_VERSION } from '../src/lib/media';
import type { RemoteConfig } from '../src/types';

function makeSampleConfig(overrides?: Partial<RemoteConfig['updatePolicy']>): RemoteConfig {
  return {
    schemaVersion: 1,
    updatedAt: '2026-12-22T12:00:00Z',
    updatePolicy: {
      recommendedVersion: null,
      minimumSafeVersion: null,
      disabledVersions: [],
      criticalVersions: [],
      releaseNotesOverrides: {},
      ...overrides,
    },
    announcements: [
      {
        id: 'info-1',
        title: 'Info notice',
        message: 'General update.',
        date: '2026-12-22',
        severity: 'info',
        active: true,
      },
      {
        id: 'maint-1',
        title: 'Scheduled maintenance',
        message: 'Release endpoint briefly unavailable.',
        date: '2026-12-22',
        severity: 'maintenance',
        active: true,
      },
      {
        id: 'inactive-1',
        title: 'Hidden notice',
        message: 'Should never show.',
        date: '2026-12-22',
        severity: 'warning',
        active: false,
      },
      {
        id: 'scoped-1',
        title: 'Legacy users only',
        message: 'Upgrade soon.',
        date: '2026-12-22',
        severity: 'warning',
        active: true,
        minVersion: '0.1.0',
        maxVersion: '0.1.9',
      },
    ],
  };
}

describe('semver helpers', () => {
  it('parses valid semver strings and rejects invalid ones', () => {
    expect(parseSemver('0.2.0')).toEqual({ major: 0, minor: 2, patch: 0, prerelease: [] });
    expect(parseSemver('v1.4.2-beta.1')).toEqual({
      major: 1,
      minor: 4,
      patch: 2,
      prerelease: ['beta', '1'],
    });
    expect(parseSemver('not-a-version')).toBeNull();
    expect(parseSemver('1.2')).toBeNull();
  });

  it('orders release and prerelease versions correctly', () => {
    expect(compareSemver('0.2.0', '0.2.0')).toBe(0);
    expect(compareSemver('0.2.1', '0.2.0')).toBe(1);
    expect(compareSemver('0.1.9', '0.2.0')).toBe(-1);
    expect(compareSemver('1.0.0-beta.1', '1.0.0')).toBe(-1);
    expect(compareSemver('1.0.0', '1.0.0-rc.1')).toBe(1);
    expect(compareSemver('1.0.0-alpha.2', '1.0.0-alpha.10')).toBe(-1);
  });
});

describe('URL safety and host allowlist', () => {
  it('allows only HTTPS URLs without embedded credentials', () => {
    expect(isSafeHttpsUrl('https://github.com/hamzakarkich/VJexa')).toBe(true);
    expect(isSafeHttpsUrl('http://github.com/hamzakarkich/VJexa')).toBe(false);
    expect(isSafeHttpsUrl('https://user:pass@github.com/hamzakarkich/VJexa')).toBe(false);
    expect(isSafeHttpsUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeHttpsUrl('data:text/html,hi')).toBe(false);
    expect(isSafeHttpsUrl('')).toBe(false);
  });

  it('restricts update manifest URLs to allowed GitHub hosts over HTTPS', () => {
    expect(
      isAllowedUpdateManifestUrl(
        'https://github.com/hamzakarkich/VJexa/releases/latest/download/latest.json'
      )
    ).toBe(true);
    expect(
      isAllowedUpdateManifestUrl('https://raw.githubusercontent.com/hamzakarkich/VJexa/main/latest.json')
    ).toBe(true);
    expect(isAllowedUpdateManifestUrl('https://evil.example.com/latest.json')).toBe(false);
    expect(isAllowedUpdateManifestUrl('http://github.com/latest.json')).toBe(false);
  });
});

describe('remoteConfig validation & announcements', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('validates the repository remote-config/vjexa-config.json file', () => {
    const filePath = path.resolve(process.cwd(), 'remote-config', 'vjexa-config.json');
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const validated = validateRemoteConfig(raw);
    expect(validated).not.toBeNull();
    expect(validated!.schemaVersion).toBe(1);
    expect(Array.isArray(validated!.announcements)).toBe(true);
  });

  it('rejects malformed schemas and sanitizes unsafe links and endpoints', () => {
    expect(validateRemoteConfig(null)).toBeNull();
    expect(validateRemoteConfig({ schemaVersion: 2, updatedAt: '2026-12-22T00:00:00Z', updatePolicy: {} })).toBeNull();

    const sanitized = validateRemoteConfig({
      schemaVersion: 1,
      updatedAt: '2026-12-22T12:00:00Z',
      updatePolicy: {
        recommendedVersion: 'v0.3.0',
        minimumSafeVersion: 'invalid',
        disabledVersions: ['0.2.5', 'nope'],
        criticalVersions: [
          { version: 'v0.3.0', reason: 'Security fix', allowSkip: false },
          { version: 'bad', reason: 'ignored', allowSkip: true },
        ],
        updateManifestUrl: 'https://untrusted.example.com/latest.json',
        releaseNotesOverrides: {
          '0.3.0': { notes: 'Important notes', severity: 'critical' },
          bad: { notes: 'drop me' },
        },
      },
      announcements: [
        {
          id: 'a1',
          title: 'Unsafe link stripped',
          message: 'Body',
          date: '2026-12-22',
          severity: 'warning',
          active: true,
          linkUrl: 'javascript:alert(1)',
          linkLabel: 'Click me',
        },
      ],
    });

    expect(sanitized).not.toBeNull();
    expect(sanitized!.updatePolicy.recommendedVersion).toBe('0.3.0');
    expect(sanitized!.updatePolicy.minimumSafeVersion).toBeNull();
    expect(sanitized!.updatePolicy.disabledVersions).toEqual(['0.2.5']);
    expect(sanitized!.updatePolicy.criticalVersions).toEqual([
      { version: '0.3.0', reason: 'Security fix', allowSkip: false },
    ]);
    expect(sanitized!.updatePolicy.updateManifestUrl).toBeUndefined();
    expect(Object.keys(sanitized!.updatePolicy.releaseNotesOverrides)).toEqual(['0.3.0']);
    expect(sanitized!.announcements[0].linkUrl).toBeUndefined();
    expect(sanitized!.announcements[0].linkLabel).toBeUndefined();

    // Blank announcement dates must be rejected
    const withBlankDate = validateRemoteConfig({
      schemaVersion: 1,
      updatedAt: '2026-12-22T12:00:00Z',
      updatePolicy: {},
      announcements: [
        { id: 'blank', title: 'Blank date', message: 'Body', date: '   ', active: true },
      ],
    });
    expect(withBlankDate!.announcements).toHaveLength(0);
  });

  it('filters inactive, version-scoped, and dismissed announcements (keeping maintenance visible)', () => {
    const config = makeSampleConfig();
    const initial = filterActiveAnnouncements(config, '0.2.0', []);
    expect(initial.map((a) => a.id)).toEqual(['info-1', 'maint-1']);

    const legacy = filterActiveAnnouncements(config, '0.1.5', []);
    expect(legacy.map((a) => a.id)).toEqual(['info-1', 'maint-1', 'scoped-1']);

    dismissAnnouncementId('info-1');
    dismissAnnouncementId('maint-1');
    const dismissed = loadDismissedAnnouncements();
    expect(dismissed).toContain('info-1');
    expect(dismissed).toContain('maint-1');

    const afterDismiss = filterActiveAnnouncements(config, '0.2.0', dismissed);
    expect(afterDismiss.map((a) => a.id)).toEqual(['maint-1']);
  });

  it('suppresses self-update and older-version release announcements while showing newer updates', () => {
    const releaseCfg: RemoteConfig = {
      schemaVersion: 1,
      updatedAt: '2026-12-28T13:44:26Z',
      updatePolicy: {
        recommendedVersion: '0.2.135',
        minimumSafeVersion: null,
        disabledVersions: [],
        criticalVersions: [],
        releaseNotesOverrides: {},
      },
      announcements: [
        {
          id: 'vjexa-0-2-135-release',
          title: 'VJexa 0.2.135',
          message: 'A new stable update of VJexa is available with the latest improvements, fixes, and performance enhancements.',
          date: '2026-12-28',
          severity: 'feature',
          active: true,
          linkUrl: 'https://github.com/hamzakarkich/VJexa/releases/tag/stable',
          linkLabel: 'View Stable Release',
        },
        {
          id: 'vjexa-0-2-136-release',
          title: 'VJexa 0.2.136',
          message: 'A new stable update of VJexa is available.',
          date: '2026-12-29',
          severity: 'feature',
          active: true,
          linkUrl: 'https://github.com/hamzakarkich/VJexa/releases/tag/stable',
          linkLabel: 'View Stable Release',
        },
        {
          id: 'general-tip',
          title: 'Tip: Keyboard Shortcuts',
          message: 'Press B for blackout anytime during live shows.',
          date: '2026-12-28',
          severity: 'info',
          active: true,
        },
      ],
    };

    expect(extractAnnouncementTargetVersion(releaseCfg.announcements[0])).toBe('0.2.135');
    expect(extractAnnouncementTargetVersion(releaseCfg.announcements[1])).toBe('0.2.136');
    expect(extractAnnouncementTargetVersion(releaseCfg.announcements[2])).toBeNull();

    // On v0.2.135: suppress 0.2.135 self-update, keep 0.2.136 and general tip.
    expect(filterActiveAnnouncements(releaseCfg, '0.2.135', []).map((a) => a.id)).toEqual([
      'vjexa-0-2-136-release',
      'general-tip',
    ]);
    // On v0.2.136: suppress both 0.2.135 and 0.2.136, keep general tip.
    expect(filterActiveAnnouncements(releaseCfg, '0.2.136', []).map((a) => a.id)).toEqual([
      'general-tip',
    ]);
    // On v0.2.134: both newer release announcements stay visible.
    expect(filterActiveAnnouncements(releaseCfg, '0.2.134', []).map((a) => a.id)).toEqual([
      'vjexa-0-2-135-release',
      'vjexa-0-2-136-release',
      'general-tip',
    ]);
  });

  it('hides GitHub release and update announcements on Microsoft Store builds while keeping general tips', () => {
    const releaseCfg: RemoteConfig = {
      schemaVersion: 1,
      updatedAt: '2027-01-02T00:00:00Z',
      updatePolicy: {
        recommendedVersion: '1.2.160',
        minimumSafeVersion: null,
        disabledVersions: [],
        criticalVersions: [],
        releaseNotesOverrides: {},
      },
      announcements: [
        {
          id: 'vjexa-1-2-160-release',
          title: 'VJexa 1.2.160',
          message: 'A new stable update of VJexa is available with the latest improvements, fixes, and performance enhancements.',
          date: '2027-01-02',
          severity: 'feature',
          active: true,
          linkUrl: 'https://github.com/hamzakarkich/VJexa/releases/tag/stable',
          linkLabel: 'View Stable Release',
        },
        {
          id: 'general-tip',
          title: 'Tip: Keyboard Shortcuts',
          message: 'Press B for blackout anytime during live shows.',
          date: '2027-01-02',
          severity: 'info',
          active: true,
        },
        {
          id: 'maint-1',
          title: 'Service notice',
          message: 'Cloud announcements maintenance tonight.',
          date: '2027-01-02',
          severity: 'maintenance',
          active: true,
        },
      ],
    };

    expect(
      filterActiveAnnouncements(releaseCfg, '1.1.23', [], { isStoreBuild: true }).map((a) => a.id)
    ).toEqual(['general-tip', 'maint-1']);
  });
});

describe('update policy & preferences', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('applies optional, recommended, critical, minimumSafeVersion, disabled, and override policies', () => {
    const recConfig = makeSampleConfig({
      recommendedVersion: '0.3.0',
      releaseNotesOverrides: {
        '0.3.0': { notes: 'Override release notes', severity: 'optional' },
      },
    });
    const rec = applyUpdatePolicy('0.3.0', '0.2.0', 'Base notes', recConfig);
    expect(rec.blocked).toBe(false);
    expect(rec.info.severity).toBe('recommended');
    expect(rec.info.notes).toBe('Override release notes');
    expect(rec.info.allowSkip).toBe(true);

    const critConfig = makeSampleConfig({
      criticalVersions: [{ version: '0.3.1', reason: 'Critical security patch', allowSkip: false }],
    });
    const crit = applyUpdatePolicy('0.3.1', '0.2.0', 'Base', critConfig);
    expect(crit.blocked).toBe(false);
    expect(crit.info.severity).toBe('critical');
    expect(crit.info.allowSkip).toBe(false);
    expect(crit.info.criticalReason).toBe('Critical security patch');

    const minConfig = makeSampleConfig({ minimumSafeVersion: '0.2.5' });
    const min = applyUpdatePolicy('0.3.0', '0.2.0', 'Base', minConfig);
    expect(min.info.severity).toBe('critical');
    expect(min.info.allowSkip).toBe(false);

    const disabledConfig = makeSampleConfig({ disabledVersions: ['0.3.2'] });
    const dis = applyUpdatePolicy('0.3.2', '0.2.0', 'Base', disabledConfig);
    expect(dis.blocked).toBe(true);
    expect(dis.info.canInstallInApp).toBe(false);

    // Non-GitHub releaseUrl must fall back to the official GitHub Releases page
    const spoofed = applyUpdatePolicy(
      '0.3.3',
      '0.2.0',
      'Base',
      null,
      undefined,
      false,
      'https://evil.example.com/fake-installer.exe'
    );
    expect(spoofed.info.releaseUrl).toBe('https://github.com/hamzakarkich/VJexa/releases');
  });

  it('persists preferences and snooze deadlines', () => {
    const initial = loadUpdatePreferences();
    expect(initial.autoCheckUpdates).toBe(true);

    saveUpdatePreferences({ ...initial, autoCheckUpdates: false, lastCheckedAt: '2026-12-22T10:00:00Z' });
    expect(loadUpdatePreferences().autoCheckUpdates).toBe(false);

    const snoozed = snoozeUpdateVersion('0.3.0', 24);
    expect(isUpdateSnoozed('0.3.0', snoozed, Date.now() + 60_000)).toBe(true);
    expect(isUpdateSnoozed('0.4.0', snoozed, Date.now() + 60_000)).toBe(false);
    expect(isUpdateSnoozed('0.3.0', snoozed, Date.now() + 25 * 60 * 60 * 1000)).toBe(false);
  });
});

describe('checkForUpdates and downloadAndInstallUpdate', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    localStorage.clear();
    mockTauriCheck.mockReset();
    mockTauriRelaunch.mockReset();
    delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
  });

  function enableMockTauriRuntime(
    configured: boolean,
    currentVersion = APP_VERSION,
    isStoreBuild = false
  ) {
    (window as unknown as { __TAURI_INTERNALS__: { invoke: ReturnType<typeof vi.fn> } }).__TAURI_INTERNALS__ = {
      invoke: vi.fn(async (cmd: string) => {
        if (cmd === 'get_updater_status') {
          return {
            configured,
            endpoint: configured
              ? 'https://github.com/hamzakarkich/VJexa/releases/latest/download/latest.json'
              : null,
            current_version: currentVersion,
            reason: isStoreBuild
              ? 'Updates are managed automatically by the Microsoft Store.'
              : configured
              ? null
              : 'Update signing public key is not configured for this build.',
            is_store_build: isStoreBuild,
          };
        }
        return null;
      }),
    };
  }

  it('never queries GitHub Releases or surfaces external updates on Microsoft Store builds', async () => {
    enableMockTauriRuntime(false, '1.1.23', true);
    const fetchSpy = vi.fn(async (url: RequestInfo | URL) => {
      const s = String(url);
      if (s.includes('vjexa-config.json')) {
        return new Response(JSON.stringify(makeSampleConfig()), { status: 200 });
      }
      throw new Error(`Unexpected external fetch on Store build: ${s}`);
    });
    globalThis.fetch = fetchSpy as typeof fetch;

    const res = await checkForUpdates();
    expect(res.status).toBe('not-configured');
    expect(res.updaterStatus.isStoreBuild).toBe(true);
    expect(res.availableUpdate).toBeNull();
    expect(res.rawUpdate).toBeNull();
    expect(res.message).toBe('Updates are managed automatically by the Microsoft Store.');
    expect(mockTauriCheck).not.toHaveBeenCalled();
    expect(
      fetchSpy.mock.calls.some(([url]) => String(url).includes('api.github.com'))
    ).toBe(false);
  });

  it('reports up-to-date when native signed updater returns null', async () => {
    enableMockTauriRuntime(true);
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify(makeSampleConfig()), { status: 200 })) as typeof fetch;
    mockTauriCheck.mockResolvedValue(null);

    const res = await checkForUpdates();
    expect(res.status).toBe('up-to-date');
    expect(res.availableUpdate).toBeNull();
    expect(res.rawUpdate).toBeNull();
  });

  it('returns available update with remote policy applied on native signed path', async () => {
    enableMockTauriRuntime(true);
    const cfg = makeSampleConfig({ recommendedVersion: '1.3.0' });
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify(cfg), { status: 200 })) as typeof fetch;
    const fakeUpdate = {
      version: '1.3.0',
      currentVersion: APP_VERSION,
      body: 'Performance improvements.',
      date: '2026-12-23T00:00:00Z',
      downloadAndInstall: vi.fn(),
      close: vi.fn(),
    };
    mockTauriCheck.mockResolvedValue(fakeUpdate);

    const res = await checkForUpdates();
    expect(res.status).toBe('available');
    expect(res.availableUpdate?.version).toBe('1.3.0');
    expect(res.availableUpdate?.severity).toBe('recommended');
    expect(res.availableUpdate?.canInstallInApp).toBe(true);
    expect(res.rawUpdate).toBe(fakeUpdate);
  });

  it('blocks installation when remote policy disables a version', async () => {
    enableMockTauriRuntime(true);
    const cfg = makeSampleConfig({ disabledVersions: ['1.3.5'] });
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify(cfg), { status: 200 })) as typeof fetch;
    mockTauriCheck.mockResolvedValue({
      version: '1.3.5',
      currentVersion: APP_VERSION,
      body: 'Pulled release',
    });

    const res = await checkForUpdates();
    expect(res.status).toBe('disabled-by-policy');
    expect(res.rawUpdate).toBeNull();
    expect(res.availableUpdate?.canInstallInApp).toBe(false);
  });

  it('handles offline errors gracefully during native update check', async () => {
    enableMockTauriRuntime(true);
    globalThis.fetch = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    }) as typeof fetch;
    mockTauriCheck.mockRejectedValue(new Error('Network request failed'));

    const res = await checkForUpdates();
    expect(res.status).toBe('offline');
    expect(res.availableUpdate).toBeNull();
  });

  it('propagates invalid signature errors without restarting', async () => {
    const progressCalls: string[] = [];
    const badUpdate = {
      downloadAndInstall: vi.fn(async () => {
        throw new Error('Signature verification failed: invalid minisign signature');
      }),
    };

    await expect(
      downloadAndInstallUpdate(badUpdate as never, (p) => progressCalls.push(p.stage))
    ).rejects.toThrow(/signature/i);
    expect(mockTauriRelaunch).not.toHaveBeenCalled();
    expect(progressCalls).toEqual([]);
  });

  it('reports download progress, installing, restarting, and calls relaunch on success', async () => {
    const stages: string[] = [];
    const percents: Array<number | null> = [];
    const goodUpdate = {
      downloadAndInstall: vi.fn(
        async (
          cb: (evt: { event: string; data: { contentLength?: number; chunkLength?: number } }) => void
        ) => {
          cb({ event: 'Started', data: { contentLength: 100 } });
          cb({ event: 'Progress', data: { chunkLength: 40 } });
          cb({ event: 'Progress', data: { chunkLength: 60 } });
          cb({ event: 'Finished', data: {} });
        }
      ),
    };
    mockTauriRelaunch.mockResolvedValue(undefined);

    await downloadAndInstallUpdate(goodUpdate as never, (p) => {
      stages.push(p.stage);
      percents.push(p.percent);
    });

    expect(stages).toEqual(['downloading', 'downloading', 'downloading', 'installing', 'restarting']);
    expect(percents).toEqual([0, 40, 100, 100, 100]);
    expect(mockTauriRelaunch).toHaveBeenCalledTimes(1);
  });

  it('uses read-only GitHub Releases fallback in browser mode when a newer version is published', async () => {
    globalThis.fetch = vi.fn(async (url: RequestInfo | URL) => {
      const s = String(url);
      if (s.includes('vjexa-config.json')) {
        return new Response(JSON.stringify(makeSampleConfig()), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          tag_name: 'v9.0.0',
          body: 'Major release notes',
          published_at: '2027-01-01T00:00:00Z',
          html_url: 'https://github.com/hamzakarkich/VJexa/releases/tag/v9.0.0',
        }),
        { status: 200 }
      );
    }) as typeof fetch;

    const res = await checkForUpdates();
    expect(res.status).toBe('available');
    expect(res.availableUpdate?.version).toBe('9.0.0');
    expect(res.availableUpdate?.canInstallInApp).toBe(false);
    expect(res.rawUpdate).toBeNull();
  });

  it('notifies on prerelease tags and ignores draft releases', async () => {
    globalThis.fetch = vi.fn(async (url: RequestInfo | URL) => {
      const s = String(url);
      if (s.includes('vjexa-config.json')) {
        return new Response(JSON.stringify(makeSampleConfig()), { status: 200 });
      }
      return new Response(
        JSON.stringify([
          {
            tag_name: 'v9.9.0',
            draft: true,
            prerelease: false,
            body: 'Unpublished draft',
          },
          {
            tag_name: 'v1.3.0-beta.1',
            prerelease: true,
            draft: false,
            body: 'Beta release notes',
            published_at: '2026-12-23T00:00:00Z',
            html_url: 'https://github.com/hamzakarkich/VJexa/releases/tag/v1.3.0-beta.1',
          },
        ]),
        { status: 200 }
      );
    }) as typeof fetch;

    const res = await checkForUpdates();
    expect(res.status).toBe('available');
    expect(res.availableUpdate?.version).toBe('1.3.0-beta.1');
    expect(res.availableUpdate?.canInstallInApp).toBe(false);
  });

  it('notifies on rolling nightly pre-release builds even when signed updater returns null', async () => {
    enableMockTauriRuntime(true);
    mockTauriCheck.mockResolvedValue(null);
    globalThis.fetch = vi.fn(async (url: RequestInfo | URL) => {
      const s = String(url);
      if (s.includes('vjexa-config.json')) {
        return new Response(JSON.stringify(makeSampleConfig()), { status: 200 });
      }
      return new Response(
        JSON.stringify([
          {
            tag_name: 'nightly',
            name: `VJexa ${APP_VERSION}-build.14 (Auto Build #14)`,
            prerelease: true,
            draft: false,
            body: 'Automatic Windows build from main',
            published_at: '2026-12-23T12:00:00Z',
            html_url: 'https://github.com/hamzakarkich/VJexa/releases/tag/nightly',
          },
        ]),
        { status: 200 }
      );
    }) as typeof fetch;

    const res = await checkForUpdates();
    expect(res.status).toBe('available');
    expect(res.availableUpdate?.version).toBe(`${APP_VERSION}-build.14`);
    expect(res.availableUpdate?.canInstallInApp).toBe(false);
    expect(res.rawUpdate).toBeNull();
  });

  it('ignores nightly builds whose base version is older than the installed version', async () => {
    globalThis.fetch = vi.fn(async (url: RequestInfo | URL) => {
      const s = String(url);
      if (s.includes('vjexa-config.json')) {
        return new Response(JSON.stringify(makeSampleConfig()), { status: 200 });
      }
      return new Response(
        JSON.stringify([
          {
            tag_name: 'nightly',
            name: 'VJexa 0.2.0-build.14 (Auto Build #14)',
            prerelease: true,
            draft: false,
            body: 'Older base build',
            published_at: '2026-12-23T12:00:00Z',
            html_url: 'https://github.com/hamzakarkich/VJexa/releases/tag/nightly',
          },
        ]),
        { status: 200 }
      );
    }) as typeof fetch;

    const res = await checkForUpdates();
    expect(res.status).toBe('up-to-date');
    expect(res.availableUpdate).toBeNull();
  });

  it('notifies on newer rolling stable build versions even when prerelease is false', async () => {
    enableMockTauriRuntime(true, '0.2.52');
    mockTauriCheck.mockResolvedValue(null);
    globalThis.fetch = vi.fn(async (url: RequestInfo | URL) => {
      const s = String(url);
      if (s.includes('vjexa-config.json')) {
        return new Response(JSON.stringify(makeSampleConfig()), { status: 200 });
      }
      return new Response(
        JSON.stringify([
          {
            tag_name: 'stable',
            name: 'VJexa 0.2.53 (Stable)',
            prerelease: false,
            draft: false,
            body: 'Automatic Windows build from main (#53)',
            published_at: '2026-12-25T12:00:00Z',
            html_url: 'https://github.com/hamzakarkich/VJexa/releases/tag/stable',
          },
        ]),
        { status: 200 }
      );
    }) as typeof fetch;

    const res = await checkForUpdates();
    expect(res.status).toBe('available');
    expect(res.availableUpdate?.version).toBe('0.2.53');
    expect(res.availableUpdate?.currentVersion).toBe('0.2.52');
    expect(res.message).toContain('0.2.53');
  });

  it('reports up-to-date with the installed build version when rolling stable matches it', async () => {
    enableMockTauriRuntime(true, '0.2.52');
    mockTauriCheck.mockResolvedValue(null);
    globalThis.fetch = vi.fn(async (url: RequestInfo | URL) => {
      const s = String(url);
      if (s.includes('vjexa-config.json')) {
        return new Response(JSON.stringify(makeSampleConfig()), { status: 200 });
      }
      return new Response(
        JSON.stringify([
          {
            tag_name: 'stable',
            name: 'VJexa 0.2.52 (Stable)',
            prerelease: false,
            draft: false,
            published_at: '2026-12-25T12:00:00Z',
            html_url: 'https://github.com/hamzakarkich/VJexa/releases/tag/stable',
          },
        ]),
        { status: 200 }
      );
    }) as typeof fetch;

    const res = await checkForUpdates();
    expect(res.status).toBe('up-to-date');
    expect(res.message).toBe('You are running the latest version (v0.2.52).');
  });

  it('ignores signed updater payloads that are not newer than the installed build version', async () => {
    enableMockTauriRuntime(true, '0.2.52');
    globalThis.fetch = vi.fn(
      async () => new Response(JSON.stringify(makeSampleConfig()), { status: 200 })
    ) as typeof fetch;
    mockTauriCheck.mockResolvedValue({
      version: '0.2.52',
      currentVersion: '0.2.2',
      body: 'Same build',
    });

    const res = await checkForUpdates();
    expect(res.status).toBe('up-to-date');
    expect(res.availableUpdate).toBeNull();
    expect(res.message).toBe('You are running the latest version (v0.2.52).');
  });

  it('sorts dated rolling releases ahead of releases with missing published_at', async () => {
    globalThis.fetch = vi.fn(async (url: RequestInfo | URL) => {
      const s = String(url);
      if (s.includes('vjexa-config.json')) {
        return new Response(JSON.stringify(makeSampleConfig()), { status: 200 });
      }
      return new Response(
        JSON.stringify([
          {
            tag_name: 'nightly-undated',
            name: `VJexa ${APP_VERSION}-build.10 (Auto Build #10)`,
            prerelease: true,
            draft: false,
            html_url: 'https://github.com/hamzakarkich/VJexa/releases/tag/nightly-undated',
          },
          {
            tag_name: 'nightly',
            name: `VJexa ${APP_VERSION}-build.20 (Auto Build #20)`,
            prerelease: true,
            draft: false,
            published_at: '2026-12-25T10:00:00Z',
            html_url: 'https://github.com/hamzakarkich/VJexa/releases/tag/nightly',
          },
        ]),
        { status: 200 }
      );
    }) as typeof fetch;

    const res = await checkForUpdates();
    expect(res.status).toBe('available');
    expect(res.availableUpdate?.version).toBe(`${APP_VERSION}-build.20`);
  });
});
