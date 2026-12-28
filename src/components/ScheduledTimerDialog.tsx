import { useEffect, useMemo } from 'react';
import { AlertTriangle, Clock, Hourglass, Play, Timer } from 'lucide-react';
import type { Clip, Deck } from '../types';
import {
  formatRemainingTime,
  formatTriggerSummary,
  parseClockTime,
  resolveCountdownTimestamp,
  resolveNextClockTimestamp,
  type ScheduledCueAction,
  type ScheduledCueConfig,
  type ScheduledCueMode,
} from '../lib/scheduledCue';
import { DialogFrame } from './ui/DialogFrame';

interface ScheduledTimerDialogProps {
  decks: Deck[];
  availabilityByPath: Map<string, boolean>;
  config: ScheduledCueConfig;
  armed: boolean;
  targetMs: number | null;
  nowMs: number;
  onChangeConfig: (next: ScheduledCueConfig) => void;
  onStart: () => void;
  onCancel: () => void;
  onTestNow: () => void;
  onClose: () => void;
}

function isSchedulableClip(clip: Clip): boolean {
  return clip.mediaType === 'video' || clip.mediaType === 'image' || clip.mediaType === 'audio';
}

export function ScheduledTimerDialog({
  decks,
  availabilityByPath,
  config,
  armed,
  targetMs,
  nowMs,
  onChangeConfig,
  onStart,
  onCancel,
  onTestNow,
  onClose,
}: ScheduledTimerDialogProps) {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const deckGroups = useMemo(
    () =>
      decks
        .map((deck) => ({
          id: deck.id,
          name: deck.name,
          clips: deck.clips.filter(isSchedulableClip),
        }))
        .filter((group) => group.clips.length > 0),
    [decks]
  );

  const allClips = useMemo(
    () => deckGroups.flatMap((group) => group.clips),
    [deckGroups]
  );

  const selectedClip = useMemo(
    () => allClips.find((clip) => clip.id === config.clipId) ?? null,
    [allClips, config.clipId]
  );

  const selectedClipAvailable =
    selectedClip !== null && availabilityByPath.get(selectedClip.path) === true;

  const hasClips = allClips.length > 0;
  const canTrigger = selectedClip !== null && selectedClipAvailable;

  const previewTargetMs = useMemo(() => {
    if (armed && targetMs !== null) return targetMs;
    if (config.mode === 'clock') {
      const { hh, mm, ss } = parseClockTime(config.clockTime);
      return resolveNextClockTimestamp(hh, mm, ss, nowMs);
    }
    return resolveCountdownTimestamp(config.countdownMinutes, config.countdownSeconds, nowMs);
  }, [armed, targetMs, config.mode, config.clockTime, config.countdownMinutes, config.countdownSeconds, nowMs]);

  const remainingMs = Math.max(0, previewTargetMs - nowMs);

  const update = (patch: Partial<ScheduledCueConfig>) => {
    onChangeConfig({ ...config, ...patch });
  };

  const setMode = (mode: ScheduledCueMode) => {
    update({ mode });
  };

  const setAction = (action: ScheduledCueAction) => {
    update({ action });
  };

  return (
    <DialogFrame
      title="Scheduled Timer"
      titleId="scheduled-timer-title"
      subtitle={armed && targetMs !== null ? `T-${formatRemainingTime(remainingMs)}` : undefined}
      icon={<Timer className={`h-4 w-4 ${armed ? 'text-vj-primary' : 'text-vj-text-muted'}`} />}
      widthClass="w-[460px]"
      onClose={onClose}
      footer={
        <>
          <div className="truncate font-mono text-[11px] tabular-nums text-vj-text-muted">
            {armed && targetMs !== null ? (
              <span className="text-vj-primary-text">
                {formatTriggerSummary(targetMs, nowMs)}
              </span>
            ) : hasClips ? (
              <span>{formatTriggerSummary(previewTargetMs, nowMs)}</span>
            ) : (
              <span>Add a clip to a deck to schedule</span>
            )}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={!canTrigger}
              onClick={onTestNow}
              className="vj-btn vj-btn-ghost vj-btn-sm"
              title={
                selectedClip && !selectedClipAvailable
                  ? "This clip's file is missing or unavailable"
                  : 'Trigger the selected clip immediately with these settings'
              }
            >
              <Play className="h-3 w-3" />
              <span>Test now</span>
            </button>
            {armed ? (
              <button
                type="button"
                onClick={onCancel}
                className="vj-btn vj-btn-danger vj-btn-sm"
              >
                Cancel Timer
              </button>
            ) : (
              <button
                type="button"
                disabled={!canTrigger}
                onClick={onStart}
                title={
                  selectedClip && !selectedClipAvailable
                    ? "This clip's file is missing or unavailable"
                    : undefined
                }
                className="vj-btn vj-btn-primary vj-btn-sm"
              >
                Start Timer
              </button>
            )}
          </div>
        </>
      }
    >
      <div className="space-y-4">
        {/* 1. Clip selector */}
        <div className="space-y-1.5">
          <label
            htmlFor="scheduled-cue-clip"
            className="block text-[11px] font-medium uppercase tracking-wider text-vj-text-muted"
          >
            Clip
          </label>
          {hasClips ? (
            <>
              <select
                id="scheduled-cue-clip"
                value={selectedClip ? config.clipId : ''}
                disabled={armed}
                onChange={(e) => update({ clipId: e.target.value })}
                className="vj-select w-full"
              >
                {!selectedClip && <option value="">Select a clip...</option>}
                {deckGroups.map((group) => (
                  <optgroup key={group.id} label={group.name}>
                    {group.clips.map((clip) => {
                      const available = availabilityByPath.get(clip.path) === true;
                      return (
                        <option key={clip.id} value={clip.id}>
                          {clip.name} ({clip.mediaType}
                          {available ? '' : ' · missing'})
                        </option>
                      );
                    })}
                  </optgroup>
                ))}
              </select>
              {selectedClip && !selectedClipAvailable && (
                <p
                  role="alert"
                  className="flex items-center gap-1.5 text-[11px] text-vj-warning-text"
                >
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-vj-warning" />
                  <span>This clip&apos;s file is missing or unavailable.</span>
                </p>
              )}
            </>
          ) : (
            <div className="rounded-md border border-dashed border-vj-border bg-vj-surface-dim px-3 py-2.5 text-[12px] text-vj-text-muted">
              No video, image, or audio clips are loaded in your decks yet.
            </div>
          )}
        </div>

        {/* 2. When (Exact Time / Countdown) */}
        <div className="space-y-2">
          <span className="block text-[11px] font-medium uppercase tracking-wider text-vj-text-muted">
            When
          </span>
          <div className="grid grid-cols-2 gap-1.5 rounded-md border border-vj-border bg-vj-surface-dim p-1">
            <button
              type="button"
              disabled={armed}
              aria-pressed={config.mode === 'clock'}
              onClick={() => setMode('clock')}
              className={`vj-btn vj-btn-sm justify-center ${
                config.mode === 'clock'
                  ? 'border border-vj-primary-border bg-vj-primary-soft text-vj-primary-text'
                  : 'vj-btn-ghost'
              }`}
            >
              <Clock className="h-3.5 w-3.5" />
              <span>Exact Time</span>
            </button>
            <button
              type="button"
              disabled={armed}
              aria-pressed={config.mode === 'countdown'}
              onClick={() => setMode('countdown')}
              className={`vj-btn vj-btn-sm justify-center ${
                config.mode === 'countdown'
                  ? 'border border-vj-primary-border bg-vj-primary-soft text-vj-primary-text'
                  : 'vj-btn-ghost'
              }`}
            >
              <Hourglass className="h-3.5 w-3.5" />
              <span>Countdown</span>
            </button>
          </div>

          {config.mode === 'clock' ? (
            <input
              type="time"
              step={1}
              disabled={armed}
              aria-label="Exact trigger time"
              value={config.clockTime}
              onChange={(e) => update({ clockTime: e.target.value || '00:00:00' })}
              className="vj-input w-full font-mono tabular-nums"
            />
          ) : (
            <div className="grid grid-cols-2 gap-3">
              <label className="space-y-1">
                <span className="block text-[11px] text-vj-text-muted">Minutes</span>
                <input
                  type="number"
                  min={0}
                  max={1440}
                  step={1}
                  disabled={armed}
                  value={config.countdownMinutes}
                  onChange={(e) => {
                    const next = Math.max(0, Math.min(1440, Math.trunc(Number(e.target.value) || 0)));
                    update({ countdownMinutes: next });
                  }}
                  className="vj-input w-full font-mono tabular-nums"
                />
              </label>
              <label className="space-y-1">
                <span className="block text-[11px] text-vj-text-muted">Seconds</span>
                <input
                  type="number"
                  min={0}
                  max={59}
                  step={1}
                  disabled={armed}
                  value={config.countdownSeconds}
                  onChange={(e) => {
                    const next = Math.max(0, Math.min(59, Math.trunc(Number(e.target.value) || 0)));
                    update({ countdownSeconds: next });
                  }}
                  className="vj-input w-full font-mono tabular-nums"
                />
              </label>
            </div>
          )}
        </div>

        {/* 3. On trigger action */}
        <div className="space-y-1.5">
          <label
            htmlFor="scheduled-cue-action"
            className="block text-[11px] font-medium uppercase tracking-wider text-vj-text-muted"
          >
            On trigger
          </label>
          <select
            id="scheduled-cue-action"
            value={config.action}
            disabled={armed}
            onChange={(e) => setAction(e.target.value === 'fade' ? 'fade' : 'cut')}
            className="vj-select w-full"
          >
            <option value="cut">Stop all &amp; Play</option>
            <option value="fade">Fade &amp; Play (1s)</option>
          </select>
        </div>

        {/* 4. Loop clip toggle */}
        <label className="flex cursor-pointer items-center gap-2.5 rounded-md border border-vj-border bg-vj-surface-dim px-3 py-2 text-[12px] text-vj-text select-none">
          <input
            type="checkbox"
            checked={config.loop}
            disabled={armed}
            onChange={(e) => update({ loop: e.target.checked })}
            className="h-3.5 w-3.5 accent-vj-primary"
          />
          <span>Loop clip</span>
        </label>
      </div>
    </DialogFrame>
  );
}
