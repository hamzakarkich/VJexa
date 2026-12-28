import { describe, expect, it } from 'vitest';
import {
  formatClockTime,
  formatRemainingTime,
  formatTriggerDayLabel,
  formatTriggerSummary,
  isTomorrowLocal,
  parseClockTime,
  resolveCountdownTimestamp,
  resolveNextClockTimestamp,
  shouldFireScheduledCue,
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
});
