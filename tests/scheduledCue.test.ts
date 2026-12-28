import { describe, expect, it } from 'vitest';
import {
  MAX_SCHEDULED_CUES,
  collectDueScheduledCues,
  formatClockTime,
  formatRemainingTime,
  formatTriggerDayLabel,
  formatTriggerSummary,
  formatWallClockNow,
  getNextArmedCue,
  isTomorrowLocal,
  parseClockTime,
  resolveCountdownTimestamp,
  resolveCueTargetTimestamp,
  resolveNextClockTimestamp,
  sanitizeLoadedCues,
  shouldFireScheduledCue,
  sortScheduledCues,
  type ScheduledCueItem,
} from '../src/lib/scheduledCue';

describe('scheduledCue', () => {
  describe('parseClockTime', () => {
    it('parses HH:MM:SS and HH:MM strings with clamping', () => {
      expect(parseClockTime('23:59:08')).toEqual({ hh: 23, mm: 59, ss: 8 });
      expect(parseClockTime('08:30')).toEqual({ hh: 8, mm: 30, ss: 0 });
      expect(parseClockTime('29:99:99')).toEqual({ hh: 23, mm: 59, ss: 59 });
      expect(parseClockTime('-1:-5:abc')).toEqual({ hh: 0, mm: 0, ss: 0 });
    });
  });

  describe('resolveNextClockTimestamp', () => {
    it('targets later today when the clock time has not passed yet', () => {
      const now = new Date(2026, 11, 31, 10, 0, 0, 0).getTime();
      const target = resolveNextClockTimestamp(23, 59, 8, now);
      const d = new Date(target);
      expect(d.getFullYear()).toBe(2026);
      expect(d.getMonth()).toBe(11);
      expect(d.getDate()).toBe(31);
      expect(d.getHours()).toBe(23);
      expect(d.getMinutes()).toBe(59);
      expect(d.getSeconds()).toBe(8);
      expect(d.getMilliseconds()).toBe(0);
    });

    it('rolls over to tomorrow when the clock time has already passed', () => {
      const now = new Date(2026, 11, 31, 23, 59, 10, 0).getTime();
      const target = resolveNextClockTimestamp(23, 59, 8, now);
      const d = new Date(target);
      expect(d.getFullYear()).toBe(2027);
      expect(d.getMonth()).toBe(0);
      expect(d.getDate()).toBe(1);
      expect(d.getHours()).toBe(23);
      expect(d.getMinutes()).toBe(59);
      expect(d.getSeconds()).toBe(8);
    });

    it('rolls over to tomorrow when target equals now exactly', () => {
      const now = new Date(2026, 5, 15, 12, 0, 0, 0).getTime();
      const target = resolveNextClockTimestamp(12, 0, 0, now);
      const d = new Date(target);
      expect(d.getDate()).toBe(16);
      expect(d.getHours()).toBe(12);
      expect(d.getMinutes()).toBe(0);
      expect(d.getSeconds()).toBe(0);
    });

    it('clamps out-of-range hour, minute, and second values', () => {
      const now = new Date(2026, 5, 15, 10, 0, 0, 0).getTime();
      const target = resolveNextClockTimestamp(42, 75, 90, now);
      const d = new Date(target);
      expect(d.getHours()).toBe(23);
      expect(d.getMinutes()).toBe(59);
      expect(d.getSeconds()).toBe(59);
    });
  });

  describe('resolveCountdownTimestamp', () => {
    it('adds minutes and seconds cleanly to nowMs', () => {
      const now = 1_000_000;
      expect(resolveCountdownTimestamp(5, 30, now)).toBe(now + 330_000);
    });

    it('clamps zero, negative, NaN, and Infinity values to at least 1000 ms', () => {
      const now = 1_000_000;
      expect(resolveCountdownTimestamp(0, 0, now)).toBe(now + 1000);
      expect(resolveCountdownTimestamp(-5, -10, now)).toBe(now + 1000);
      expect(resolveCountdownTimestamp(Number.NaN, Number.POSITIVE_INFINITY, now)).toBe(now + 1000);
    });
  });

  describe('shouldFireScheduledCue', () => {
    it('returns true only when armed, not fired, target valid, and nowMs >= targetMs', () => {
      expect(shouldFireScheduledCue(1000, true, false, 1000)).toBe(true);
      expect(shouldFireScheduledCue(1000, true, false, 1500)).toBe(true);
      expect(shouldFireScheduledCue(1000, true, false, 999)).toBe(false);
      expect(shouldFireScheduledCue(1000, false, false, 2000)).toBe(false);
      expect(shouldFireScheduledCue(1000, true, true, 2000)).toBe(false);
      expect(shouldFireScheduledCue(null, true, false, 2000)).toBe(false);
      expect(shouldFireScheduledCue(Number.NaN, true, false, 2000)).toBe(false);
    });
  });

  describe('formatRemainingTime', () => {
    it('formats MM:SS under one hour and HH:MM:SS at or above one hour without negatives', () => {
      expect(formatRemainingTime(0)).toBe('00:00');
      expect(formatRemainingTime(-5000)).toBe('00:00');
      expect(formatRemainingTime(500)).toBe('00:01');
      expect(formatRemainingTime(1000)).toBe('00:01');
      expect(formatRemainingTime(65_000)).toBe('01:05');
      expect(formatRemainingTime(3_600_000)).toBe('01:00:00');
      expect(formatRemainingTime(3_661_000)).toBe('01:01:01');
      expect(formatRemainingTime(Number.NaN)).toBe('00:00');
    });
  });

  describe('formatClockTime', () => {
    it('formats local wall-clock time as zero-padded HH:MM:SS', () => {
      const ts = new Date(2026, 0, 1, 7, 5, 9, 0).getTime();
      expect(formatClockTime(ts)).toBe('07:05:09');
    });
  });

  describe('isTomorrowLocal & formatTriggerDayLabel', () => {
    it('distinguishes Today from Tomorrow across midnight, month, and year rollovers', () => {
      const now = new Date(2026, 11, 31, 11, 48, 26, 0).getTime();
      const sameDay = new Date(2026, 11, 31, 23, 59, 8, 0).getTime();
      const tomorrow = new Date(2027, 0, 1, 0, 0, 0, 0).getTime();
      const later = new Date(2027, 0, 3, 9, 15, 0, 0).getTime();

      expect(isTomorrowLocal(sameDay, now)).toBe(false);
      expect(isTomorrowLocal(tomorrow, now)).toBe(true);
      expect(isTomorrowLocal(later, now)).toBe(false);

      expect(formatTriggerDayLabel(sameDay, now)).toBe('Today');
      expect(formatTriggerDayLabel(tomorrow, now)).toBe('Tomorrow');
      expect(formatTriggerDayLabel(later, now)).toBe('2027-01-03');
    });

    it('handles non-finite timestamps safely', () => {
      expect(isTomorrowLocal(Number.NaN, Date.now())).toBe(false);
      expect(isTomorrowLocal(Date.now(), Number.NaN)).toBe(false);
    });
  });

  describe('formatTriggerSummary', () => {
    it('formats same-day trigger with 24h clock and remaining time', () => {
      const now = new Date(2026, 11, 28, 19, 46, 38, 0).getTime();
      const target = resolveNextClockTimestamp(23, 59, 8, now);
      expect(formatTriggerSummary(target, now)).toBe('Today 23:59:08 · in 04:12:30');
    });

    it('formats next-day rollover trigger with Tomorrow, 24h clock, and remaining time', () => {
      const now = new Date(2026, 11, 28, 11, 48, 26, 0).getTime();
      const target = resolveNextClockTimestamp(0, 0, 0, now);
      expect(formatTriggerSummary(target, now)).toBe('Tomorrow 00:00:00 · in 12:11:34');
    });

    it('formats short sub-hour countdown cleanly', () => {
      const now = new Date(2026, 5, 15, 14, 0, 0, 0).getTime();
      const target = resolveCountdownTimestamp(5, 0, now);
      expect(formatTriggerSummary(target, now)).toBe('Today 14:05:00 · in 05:00');
    });
  });

  describe('multi-cue helpers', () => {
    const makeCue = (overrides: Partial<ScheduledCueItem>): ScheduledCueItem => ({
      id: 'cue-1',
      clipId: 'clip-1',
      mode: 'clock',
      clockTime: '22:00:00',
      countdownMinutes: 5,
      countdownSeconds: 0,
      action: 'cut',
      loop: false,
      armed: false,
      targetMs: null,
      fired: false,
      ...overrides,
    });

    it('getNextArmedCue returns earliest armed unfired cue and skips invalid/fired entries', () => {
      expect(getNextArmedCue([])).toBeNull();
      expect(
        getNextArmedCue([
          makeCue({ id: 'a', armed: false, targetMs: 1000 }),
          makeCue({ id: 'b', armed: true, fired: true, targetMs: 500 }),
          makeCue({ id: 'c', armed: true, targetMs: null }),
        ])
      ).toBeNull();

      const next = getNextArmedCue([
        makeCue({ id: 'late', armed: true, targetMs: 5000 }),
        makeCue({ id: 'fired-early', armed: true, fired: true, targetMs: 100 }),
        makeCue({ id: 'soonest', armed: true, targetMs: 2000 }),
        makeCue({ id: 'idle-early', armed: false, targetMs: 500 }),
      ]);
      expect(next?.id).toBe('soonest');
    });

    it('collectDueScheduledCues returns due cues sorted ascending by targetMs', () => {
      const cues = [
        makeCue({ id: 'future', armed: true, targetMs: 5000 }),
        makeCue({ id: 'due-late', armed: true, targetMs: 3000 }),
        makeCue({ id: 'due-early', armed: true, targetMs: 1000 }),
        makeCue({ id: 'idle-due', armed: false, targetMs: 500 }),
        makeCue({ id: 'already-fired', armed: true, fired: true, targetMs: 500 }),
      ];

      expect(collectDueScheduledCues(cues, 999)).toEqual([]);
      expect(collectDueScheduledCues(cues, 1500).map((c) => c.id)).toEqual(['due-early']);
      expect(collectDueScheduledCues(cues, 4000).map((c) => c.id)).toEqual([
        'due-early',
        'due-late',
      ]);
    });

    it('sortScheduledCues orders armed upcoming first, then idle, then done without mutating input', () => {
      const cues = [
        makeCue({ id: 'done-1', fired: true }),
        makeCue({ id: 'idle-1', armed: false, fired: false }),
        makeCue({ id: 'armed-late', armed: true, fired: false, targetMs: 9000 }),
        makeCue({ id: 'armed-soon', armed: true, fired: false, targetMs: 2000 }),
        makeCue({ id: 'idle-2', armed: false, fired: false }),
      ];
      const snapshot = cues.map((c) => c.id);
      const sorted = sortScheduledCues(cues);

      expect(cues.map((c) => c.id)).toEqual(snapshot);
      expect(sorted.map((c) => c.id)).toEqual([
        'armed-soon',
        'armed-late',
        'idle-1',
        'idle-2',
        'done-1',
      ]);
    });

    it('sanitizeLoadedCues always forces disarmed/unfired state, deduplicates ids, validates fields, and caps at MAX_SCHEDULED_CUES', () => {
      expect(sanitizeLoadedCues(null)).toEqual([]);
      expect(sanitizeLoadedCues('bad')).toEqual([]);

      const many = Array.from({ length: MAX_SCHEDULED_CUES + 10 }, (_, idx) => ({
        id: idx === 1 ? 'cue-0' : `cue-${idx}`,
        clipId: `clip-${idx}`,
        mode: idx % 2 === 0 ? 'clock' : 'countdown',
        clockTime: '29:99:05',
        countdownMinutes: 9999,
        countdownSeconds: -5,
        action: idx % 3 === 0 ? 'fade' : 'invalid',
        loop: idx % 2 === 0,
        armed: true,
        targetMs: Date.now() + 60_000,
        fired: true,
      }));

      // Include malformed entries that must be dropped
      const loaded = sanitizeLoadedCues([null, { id: '', clipId: 'x' }, { id: 'ok', clipId: '' }, ...many]);
      expect(loaded).toHaveLength(MAX_SCHEDULED_CUES);
      expect(loaded[0]).toEqual({
        id: 'cue-0',
        clipId: 'clip-0',
        mode: 'clock',
        clockTime: '23:59:05',
        countdownMinutes: 1440,
        countdownSeconds: 0,
        action: 'fade',
        loop: true,
        armed: false,
        targetMs: null,
        fired: false,
      });
      for (const cue of loaded) {
        expect(cue.armed).toBe(false);
        expect(cue.targetMs).toBeNull();
        expect(cue.fired).toBe(false);
      }
      expect(new Set(loaded.map((c) => c.id)).size).toBe(loaded.length);
    });
  });

  describe('utcOffsetMinutes wall-clock override (WebView2 tzdata bypass)', () => {
    it('fixes the Morocco Africa/Casablanca scenario (20:33:28 UTC+0 -> Today 21:31:00 in 57:32)', () => {
      const nowMs = Date.UTC(2026, 11, 28, 20, 33, 28);
      const targetMs = resolveNextClockTimestamp(21, 31, 0, nowMs, 0);

      expect(targetMs).toBe(Date.UTC(2026, 11, 28, 21, 31, 0));
      expect(isTomorrowLocal(targetMs, nowMs, 0)).toBe(false);
      expect(formatWallClockNow(nowMs, 0)).toBe('20:33:28');
      expect(formatTriggerSummary(targetMs, nowMs, 0)).toBe('Today 21:31:00 · in 57:32');
    });

    it('handles positive offset (UTC+1 / +60 min) accurately including rollover', () => {
      const nowMs = Date.UTC(2026, 11, 28, 20, 33, 28); // 21:33:28 local at UTC+1
      expect(formatWallClockNow(nowMs, 60)).toBe('21:33:28');

      // 21:31:00 local has already passed at 21:33:28 local -> Tomorrow 21:31:00
      const targetMs = resolveNextClockTimestamp(21, 31, 0, nowMs, 60);
      expect(targetMs).toBe(Date.UTC(2026, 11, 29, 20, 31, 0));
      expect(isTomorrowLocal(targetMs, nowMs, 60)).toBe(true);
      expect(formatTriggerSummary(targetMs, nowMs, 60)).toBe('Tomorrow 21:31:00 · in 23:57:32');
    });

    it('handles negative offset (UTC-5 / -300 min) and midnight year rollover', () => {
      const nowMs = Date.UTC(2027, 0, 1, 4, 30, 0); // 2026-12-31 23:30:00 EST
      expect(formatWallClockNow(nowMs, -300)).toBe('23:30:00');

      const targetMs = resolveNextClockTimestamp(0, 0, 0, nowMs, -300); // 2027-01-01 00:00:00 EST
      expect(targetMs).toBe(Date.UTC(2027, 0, 1, 5, 0, 0));
      expect(isTomorrowLocal(targetMs, nowMs, -300)).toBe(true);
      expect(formatTriggerSummary(targetMs, nowMs, -300)).toBe('Tomorrow 00:00:00 · in 30:00');
    });

    it('keeps countdown mode pure elapsed milliseconds regardless of utcOffsetMinutes', () => {
      const nowMs = Date.UTC(2026, 11, 28, 20, 33, 28);
      const t0 = resolveCueTargetTimestamp(
        { mode: 'countdown', clockTime: '00:00:00', countdownMinutes: 5, countdownSeconds: 0 },
        nowMs,
        0
      );
      const tPlus = resolveCueTargetTimestamp(
        { mode: 'countdown', clockTime: '00:00:00', countdownMinutes: 5, countdownSeconds: 0 },
        nowMs,
        60
      );
      const tMinus = resolveCueTargetTimestamp(
        { mode: 'countdown', clockTime: '00:00:00', countdownMinutes: 5, countdownSeconds: 0 },
        nowMs,
        -300
      );
      expect(t0).toBe(nowMs + 300_000);
      expect(tPlus).toBe(nowMs + 300_000);
      expect(tMinus).toBe(nowMs + 300_000);
    });
  });
});
