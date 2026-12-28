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

export const MAX_SCHEDULED_CUES = 20;

export const SCHEDULED_CUES_STORAGE_KEY = 'vjexa_scheduled_cues_v1';

export interface ScheduledCueItem extends ScheduledCueConfig {
  id: string;
  armed: boolean;
  targetMs: number | null;
  fired: boolean;
}

/**
 * Normalizes a raw clock string into zero-padded "HH:MM:SS".
 */
export function normalizeClockTimeString(raw: unknown): string {
  if (typeof raw !== 'string') return '00:00:00';
  const { hh, mm, ss } = parseClockTime(raw);
  return `${pad2(hh)}:${pad2(mm)}:${pad2(ss)}`;
}

/**
 * Resolves the next target timestamp for either clock or countdown cue settings.
 */
export function resolveCueTargetTimestamp(
  config: Pick<ScheduledCueConfig, 'mode' | 'clockTime' | 'countdownMinutes' | 'countdownSeconds'>,
  nowMs: number
): number {
  if (config.mode === 'clock') {
    const { hh, mm, ss } = parseClockTime(config.clockTime);
    return resolveNextClockTimestamp(hh, mm, ss, nowMs);
  }
  return resolveCountdownTimestamp(config.countdownMinutes, config.countdownSeconds, nowMs);
}

/**
 * Returns the armed, unfired cue with the earliest valid finite target timestamp.
 */
export function getNextArmedCue(cues: ScheduledCueItem[]): ScheduledCueItem | null {
  let best: ScheduledCueItem | null = null;
  for (const cue of cues) {
    if (!cue.armed || cue.fired || cue.targetMs === null || !Number.isFinite(cue.targetMs)) {
      continue;
    }
    if (!best || cue.targetMs < (best.targetMs as number)) {
      best = cue;
    }
  }
  return best;
}

/**
 * Returns all armed, unfired cues that are due at `nowMs`, sorted ascending by `targetMs`.
 */
export function collectDueScheduledCues(
  cues: ScheduledCueItem[],
  nowMs: number
): ScheduledCueItem[] {
  if (!Number.isFinite(nowMs)) return [];
  return cues
    .filter((cue) => shouldFireScheduledCue(cue.targetMs, cue.armed, cue.fired, nowMs))
    .sort((a, b) => (a.targetMs as number) - (b.targetMs as number));
}

function cueSortRank(cue: ScheduledCueItem): number {
  if (cue.armed && !cue.fired) return 0;
  if (!cue.fired) return 1;
  return 2;
}

/**
 * Non-mutating sort: armed upcoming (soonest to latest), then idle/disarmed, then fired/done.
 */
export function sortScheduledCues(cues: ScheduledCueItem[]): ScheduledCueItem[] {
  return [...cues].sort((a, b) => {
    const rankDiff = cueSortRank(a) - cueSortRank(b);
    if (rankDiff !== 0) return rankDiff;
    if (cueSortRank(a) === 0) {
      const ta = a.targetMs !== null && Number.isFinite(a.targetMs) ? a.targetMs : Number.POSITIVE_INFINITY;
      const tb = b.targetMs !== null && Number.isFinite(b.targetMs) ? b.targetMs : Number.POSITIVE_INFINITY;
      return ta - tb;
    }
    return 0;
  });
}

/**
 * Safely validates persisted scheduled cues and ALWAYS forces `armed: false`,
 * `targetMs: null`, and `fired: false` on load so nothing auto-fires after restart.
 */
export function sanitizeLoadedCues(raw: unknown): ScheduledCueItem[] {
  if (!Array.isArray(raw)) return [];
  const seenIds = new Set<string>();
  const result: ScheduledCueItem[] = [];

  for (const entry of raw) {
    if (result.length >= MAX_SCHEDULED_CUES) break;
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as Record<string, unknown>;

    const id = typeof obj.id === 'string' ? obj.id.trim() : '';
    const clipId = typeof obj.clipId === 'string' ? obj.clipId.trim() : '';
    if (!id || !clipId || seenIds.has(id)) continue;
    seenIds.add(id);

    const mode: ScheduledCueMode = obj.mode === 'countdown' ? 'countdown' : 'clock';
    const action: ScheduledCueAction = obj.action === 'fade' ? 'fade' : 'cut';
    const clockTime = normalizeClockTimeString(obj.clockTime);
    const countdownMinutes = clampInt(Number(obj.countdownMinutes ?? 5), 0, 1440);
    const countdownSeconds = clampInt(Number(obj.countdownSeconds ?? 0), 0, 59);
    const loop = Boolean(obj.loop);

    result.push({
      id,
      clipId,
      mode,
      clockTime,
      countdownMinutes,
      countdownSeconds,
      action,
      loop,
      armed: false,
      targetMs: null,
      fired: false,
    });
  }

  return result;
}
