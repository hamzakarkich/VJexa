export type ScheduledCueMode = 'clock' | 'countdown';

export type ScheduledCueAction = 'cut' | 'fade';

export interface ScheduledCueConfig {
  clipId: string;
  mode: ScheduledCueMode;
  /** Local wall-clock target formatted as "HH:MM:SS". */
  clockTime: string;
  countdownMinutes: number;
  countdownSeconds: number;
  action: ScheduledCueAction;
  loop: boolean;
}

export const DEFAULT_SCHEDULED_CUE_CONFIG: ScheduledCueConfig = {
  clipId: '',
  mode: 'clock',
  clockTime: '00:00:00',
  countdownMinutes: 5,
  countdownSeconds: 0,
  action: 'cut',
  loop: false,
};

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  const rounded = Math.trunc(value);
  if (rounded < min) return min;
  if (rounded > max) return max;
  return rounded;
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/**
 * Parses an HTML time input value ("HH:MM" or "HH:MM:SS") into clamped numeric fields.
 */
export function parseClockTime(value: string): { hh: number; mm: number; ss: number } {
  const parts = value.trim().split(':');
  const hh = clampInt(Number(parts[0] ?? 0), 0, 23);
  const mm = clampInt(Number(parts[1] ?? 0), 0, 59);
  const ss = clampInt(Number(parts[2] ?? 0), 0, 59);
  return { hh, mm, ss };
}

/**
 * Resolves the next local wall-clock timestamp matching HH:MM:SS.
 * If that time is already at or before `nowMs` today, rolls forward to tomorrow
 * using local calendar arithmetic so DST transitions keep the exact wall-clock time.
 */
export function resolveNextClockTimestamp(
  hh: number,
  mm: number,
  ss: number,
  nowMs: number
): number {
  const safeNow = Number.isFinite(nowMs) ? nowMs : Date.now();
  const safeH = clampInt(hh, 0, 23);
  const safeM = clampInt(mm, 0, 59);
  const safeS = clampInt(ss, 0, 59);

  const target = new Date(safeNow);
  target.setHours(safeH, safeM, safeS, 0);

  if (target.getTime() <= safeNow) {
    target.setDate(target.getDate() + 1);
  }
  return target.getTime();
}

/**
 * Resolves a countdown target timestamp clamped to at least 1000 ms in the future.
 */
export function resolveCountdownTimestamp(
  minutes: number,
  seconds: number,
  nowMs: number
): number {
  const safeNow = Number.isFinite(nowMs) ? nowMs : Date.now();
  const safeMin = Number.isFinite(minutes) ? Math.max(0, minutes) : 0;
  const safeSec = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
  const durationMs = Math.max(1000, Math.round((safeMin * 60 + safeSec) * 1000));
  return safeNow + durationMs;
}

/**
 * Pure drift-safe trigger predicate. Returns true only when armed, not yet fired,
 * target is a valid finite timestamp, and `nowMs >= targetMs`.
 */
export function shouldFireScheduledCue(
  targetMs: number | null,
  armed: boolean,
  fired: boolean,
  nowMs: number
): boolean {
  if (!armed || fired || targetMs === null) return false;
  if (!Number.isFinite(targetMs) || !Number.isFinite(nowMs)) return false;
  return nowMs >= targetMs;
}

/**
 * Formats a remaining duration in milliseconds as "MM:SS" (< 1h) or "HH:MM:SS" (>= 1h).
 * Never returns negative values.
 */
export function formatRemainingTime(remainingMs: number): string {
  const safeMs = Number.isFinite(remainingMs) && remainingMs > 0 ? remainingMs : 0;
  const totalSec = Math.ceil(safeMs / 1000);
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;

  if (hours > 0) {
    return `${pad2(hours)}:${pad2(minutes)}:${pad2(seconds)}`;
  }
  return `${pad2(minutes)}:${pad2(seconds)}`;
}

/**
 * Formats a timestamp in local wall-clock time as "HH:MM:SS".
 */
export function formatClockTime(timestampMs: number): string {
  const d = new Date(Number.isFinite(timestampMs) ? timestampMs : 0);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function isSameLocalCalendarDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

/**
 * Returns true when `targetMs` falls on the next local calendar day after `nowMs`.
 */
export function isTomorrowLocal(targetMs: number, nowMs: number): boolean {
  if (!Number.isFinite(targetMs) || !Number.isFinite(nowMs)) return false;
  const tomorrow = new Date(nowMs);
  tomorrow.setDate(tomorrow.getDate() + 1);
  return isSameLocalCalendarDay(new Date(targetMs), tomorrow);
}

/**
 * Returns a concise local day label ("Today", "Tomorrow", or "YYYY-MM-DD").
 */
export function formatTriggerDayLabel(targetMs: number, nowMs: number): string {
  const safeTarget = Number.isFinite(targetMs) ? targetMs : 0;
  const safeNow = Number.isFinite(nowMs) ? nowMs : Date.now();
  const target = new Date(safeTarget);
  const now = new Date(safeNow);

  if (isSameLocalCalendarDay(target, now)) return 'Today';
  if (isTomorrowLocal(safeTarget, safeNow)) return 'Tomorrow';
  return `${target.getFullYear()}-${pad2(target.getMonth() + 1)}-${pad2(target.getDate())}`;
}

/**
 * Formats an unambiguous next-trigger summary using day label, 24h clock, and remaining duration.
 * Examples:
 * - "Today 23:59:08 · in 04:12:30"
 * - "Tomorrow 00:00:00 · in 12:11:34"
 */
export function formatTriggerSummary(targetMs: number, nowMs: number): string {
  const safeTarget = Number.isFinite(targetMs) ? targetMs : 0;
  const safeNow = Number.isFinite(nowMs) ? nowMs : Date.now();
  const day = formatTriggerDayLabel(safeTarget, safeNow);
  const clock = formatClockTime(safeTarget);
  const remaining = formatRemainingTime(safeTarget - safeNow);
  return `${day} ${clock} · in ${remaining}`;
}
