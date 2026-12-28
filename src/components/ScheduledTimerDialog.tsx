import { useEffect, useMemo } from 'react';
import {
  AlarmClock,
  AlertTriangle,
  Clock,
  Hourglass,
  Pencil,
  Play,
  Plus,
  Square,
  Timer,
  Trash2,
} from 'lucide-react';
import type { Clip, Deck } from '../types';
import {
  MAX_SCHEDULED_CUES,
  formatRemainingTime,
  formatTriggerSummary,
  formatWallClockNow,
  getNextArmedCue,
  resolveCueTargetTimestamp,
  sortScheduledCues,
  type ScheduledCueAction,
  type ScheduledCueConfig,
  type ScheduledCueItem,
  type ScheduledCueMode,
} from '../lib/scheduledCue';
import { DialogFrame } from './ui/DialogFrame';

interface ScheduledTimerDialogProps {
  decks: Deck[];
  availabilityByPath: Map<string, boolean>;
  cues: ScheduledCueItem[];
  draft: ScheduledCueConfig;
  editingCueId: string | null;
  nowMs: number;
  utcOffsetMinutes?: number;
  onChangeDraft: (next: ScheduledCueConfig) => void;
  onAddAndArm: () => void;
  onSaveEdit: () => void;
  onCancelEdit: () => void;
  onTestDraft: () => void;
  onToggleArmCue: (cueId: string) => void;
  onDisarmAll: () => void;
  onTestCue: (cueId: string) => void;
  onEditCue: (cueId: string) => void;
  onDeleteCue: (cueId: string) => void;
  onClose: () => void;
}

function isSchedulableClip(clip: Clip): boolean {
  return clip.mediaType === 'video' || clip.mediaType === 'image' || clip.mediaType === 'audio';
}

export function ScheduledTimerDialog({
  decks,
  availabilityByPath,
  cues,
  draft,
  editingCueId,
  nowMs,
  utcOffsetMinutes,
  onChangeDraft,
  onAddAndArm,
  onSaveEdit,
  onCancelEdit,
  onTestDraft,
  onToggleArmCue,
  onDisarmAll,
  onTestCue,
  onEditCue,
  onDeleteCue,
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

  const clipById = useMemo(() => {
    const map = new Map<string, Clip>();
    for (const clip of allClips) map.set(clip.id, clip);
    return map;
  }, [allClips]);

  const selectedClip = clipById.get(draft.clipId) ?? null;
  const selectedClipAvailable =
    selectedClip !== null && availabilityByPath.get(selectedClip.path) === true;

  const hasClips = allClips.length > 0;
  const isEditing = editingCueId !== null;
  const atLimit = !isEditing && cues.length >= MAX_SCHEDULED_CUES;
  const canTrigger = selectedClip !== null && selectedClipAvailable;
  const canSubmit = canTrigger && !atLimit;

  const previewTargetMs = useMemo(
    () => resolveCueTargetTimestamp(draft, nowMs, utcOffsetMinutes),
    [draft, nowMs, utcOffsetMinutes]
  );

  const sortedCues = useMemo(() => sortScheduledCues(cues), [cues]);
  const armedCount = useMemo(
    () => cues.filter((cue) => cue.armed && !cue.fired).length,
    [cues]
  );
  const nextArmedCue = useMemo(() => getNextArmedCue(cues), [cues]);

  const update = (patch: Partial<ScheduledCueConfig>) => {
    onChangeDraft({ ...draft, ...patch });
  };

  const setMode = (mode: ScheduledCueMode) => {
    update({ mode });
  };

  const setAction = (action: ScheduledCueAction) => {
    update({ action });
  };

  return (
    <DialogFrame
      title="Scheduled Timers"
      titleId="scheduled-timer-title"
      icon={
        <Timer
          className={`h-4 w-4 ${armedCount > 0 ? 'text-vj-primary' : 'text-vj-text-muted'}`}
        />
      }
      widthClass="w-[560px] max-w-[95vw]"
      onClose={onClose}
      footer={
        <>
          <div className="truncate font-mono text-[11px] tabular-nums text-vj-text-muted">
            {nextArmedCue && nextArmedCue.targetMs !== null ? (
              <span className="text-vj-primary-text">
                {armedCount} armed · Next: {formatTriggerSummary(nextArmedCue.targetMs, nowMs, utcOffsetMinutes)}
              </span>
            ) : (
              <span>No active timers</span>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="vj-btn vj-btn-ghost vj-btn-sm"
          >
            Close
          </button>
        </>
      }
    >
      <div className="space-y-3">
        {/* Cue Editor Form */}
        <section className="space-y-2.5">
          {isEditing && (
            <div className="flex items-center justify-between rounded-md border border-vj-primary-border bg-vj-primary-soft px-3 py-1.5 text-[11px] text-vj-primary-text">
              <span>Editing scheduled cue</span>
              <button
                type="button"
                onClick={onCancelEdit}
                className="underline hover:opacity-80"
              >
                Cancel
              </button>
            </div>
          )}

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
                  value={selectedClip ? draft.clipId : ''}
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
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="block text-[11px] font-medium uppercase tracking-wider text-vj-text-muted">
                When
              </span>
              <span
                className="font-mono text-[11px] tabular-nums text-vj-text-muted"
                title={
                  typeof utcOffsetMinutes === 'number'
                    ? `System local clock (UTC${utcOffsetMinutes >= 0 ? '+' : ''}${utcOffsetMinutes / 60})`
                    : 'Local clock'
                }
              >
                Now: <span className="text-vj-text">{formatWallClockNow(nowMs, utcOffsetMinutes)}</span>
              </span>
            </div>
            <div className="grid grid-cols-2 gap-1.5 rounded-md border border-vj-border bg-vj-surface-dim p-1">
              <button
                type="button"
                aria-pressed={draft.mode === 'clock'}
                onClick={() => setMode('clock')}
                className={`vj-btn vj-btn-sm justify-center ${
                  draft.mode === 'clock'
                    ? 'border border-vj-primary-border bg-vj-primary-soft text-vj-primary-text'
                    : 'vj-btn-ghost'
                }`}
              >
                <Clock className="h-3.5 w-3.5" />
                <span>Exact Time</span>
              </button>
              <button
                type="button"
                aria-pressed={draft.mode === 'countdown'}
                onClick={() => setMode('countdown')}
                className={`vj-btn vj-btn-sm justify-center ${
                  draft.mode === 'countdown'
                    ? 'border border-vj-primary-border bg-vj-primary-soft text-vj-primary-text'
                    : 'vj-btn-ghost'
                }`}
              >
                <Hourglass className="h-3.5 w-3.5" />
                <span>Countdown</span>
              </button>
            </div>

            {draft.mode === 'clock' ? (
              <input
                type="time"
                step={1}
                aria-label="Exact trigger time"
                value={draft.clockTime}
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
                    value={draft.countdownMinutes}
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
                    value={draft.countdownSeconds}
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

          {/* 3. On trigger + 4. Loop clip */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-[1fr_auto] sm:items-end">
            <div className="space-y-1.5">
              <label
                htmlFor="scheduled-cue-action"
                className="block text-[11px] font-medium uppercase tracking-wider text-vj-text-muted"
              >
                On trigger
              </label>
              <select
                id="scheduled-cue-action"
                value={draft.action}
                onChange={(e) => setAction(e.target.value === 'fade' ? 'fade' : 'cut')}
                className="vj-select w-full"
              >
                <option value="cut">Stop all &amp; Play</option>
                <option value="fade">Fade &amp; Play (1s)</option>
              </select>
            </div>

            <label className="flex h-[34px] cursor-pointer items-center gap-2 rounded-md border border-vj-border bg-vj-surface-dim px-3 text-[12px] text-vj-text select-none">
              <input
                type="checkbox"
                checked={draft.loop}
                onChange={(e) => update({ loop: e.target.checked })}
                className="h-3.5 w-3.5 accent-vj-primary"
              />
              <span>Loop clip</span>
            </label>
          </div>

          {/* Preview + form actions */}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
            <div className="truncate font-mono text-[11px] tabular-nums text-vj-text-muted">
              {hasClips ? (
                <span>
                  Next trigger: {formatTriggerSummary(previewTargetMs, nowMs, utcOffsetMinutes)}
                </span>
              ) : (
                <span>Add a clip to a deck to schedule</span>
              )}
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={!canTrigger}
                onClick={onTestDraft}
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
              {isEditing ? (
                <>
                  <button
                    type="button"
                    onClick={onCancelEdit}
                    className="vj-btn vj-btn-ghost vj-btn-sm"
                  >
                    Cancel Edit
                  </button>
                  <button
                    type="button"
                    disabled={!canTrigger}
                    onClick={onSaveEdit}
                    title={
                      selectedClip && !selectedClipAvailable
                        ? "This clip's file is missing or unavailable"
                        : undefined
                    }
                    className="vj-btn vj-btn-primary vj-btn-sm"
                  >
                    Save Cue
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  disabled={!canSubmit}
                  onClick={onAddAndArm}
                  title={
                    atLimit
                      ? `Maximum of ${MAX_SCHEDULED_CUES} scheduled cues reached`
                      : selectedClip && !selectedClipAvailable
                        ? "This clip's file is missing or unavailable"
                        : undefined
                  }
                  className="vj-btn vj-btn-primary vj-btn-sm"
                >
                  <Plus className="h-3.5 w-3.5" />
                  <span>Add &amp; Arm</span>
                </button>
              )}
            </div>
          </div>
        </section>

        {/* Cue List */}
        <section className="space-y-2 border-t border-vj-border pt-2.5">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-[11px] font-medium uppercase tracking-wider text-vj-text-muted">
              Scheduled Cues ({cues.length})
              {cues.length >= MAX_SCHEDULED_CUES && (
                <span className="ml-1.5 font-normal normal-case text-vj-warning-text">
                  · max {MAX_SCHEDULED_CUES}
                </span>
              )}
            </h3>
            {armedCount >= 2 && (
              <button
                type="button"
                onClick={onDisarmAll}
                className="vj-btn vj-btn-ghost vj-btn-sm text-[11px] text-vj-danger-text hover:text-vj-danger"
              >
                Disarm all
              </button>
            )}
          </div>

          {sortedCues.length === 0 ? (
            <div className="rounded-md border border-dashed border-vj-border bg-vj-surface-dim px-3 py-4 text-center text-[12px] text-vj-text-muted">
              No scheduled cues yet.
            </div>
          ) : (
            <ul className="max-h-[280px] space-y-1.5 overflow-y-auto pr-0.5">
              {sortedCues.map((cue) => {
                const clip = clipById.get(cue.clipId) ?? null;
                const available = clip !== null && availabilityByPath.get(clip.path) === true;
                const status = cue.armed && !cue.fired ? 'ARMED' : cue.fired ? 'DONE' : 'IDLE';
                const isRowEditing = editingCueId === cue.id;
                const timingLabel =
                  cue.armed && !cue.fired && cue.targetMs !== null
                    ? formatTriggerSummary(cue.targetMs, nowMs, utcOffsetMinutes)
                    : cue.mode === 'clock'
                      ? `Clock ${cue.clockTime}`
                      : `Countdown ${formatRemainingTime(
                          (cue.countdownMinutes * 60 + cue.countdownSeconds) * 1000
                        )}`;

                return (
                  <li
                    key={cue.id}
                    className={`flex items-center justify-between gap-2 rounded-md border px-3 py-1.5 ${
                      isRowEditing
                        ? 'border-vj-primary-border bg-vj-primary-soft/50'
                        : cue.armed && !cue.fired
                          ? 'border-vj-primary-border/60 bg-vj-surface-dim'
                          : 'border-vj-border bg-vj-surface-dim'
                    }`}
                  >
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span
                          className={`rounded border px-1.5 py-0.5 font-mono text-[9px] font-semibold tracking-wider ${
                            status === 'ARMED'
                              ? 'border-vj-primary-border bg-vj-primary-soft text-vj-primary-text'
                              : status === 'DONE'
                                ? 'border-vj-border bg-vj-surface text-vj-text-muted opacity-75'
                                : 'border-vj-border bg-vj-surface text-vj-text-muted'
                          }`}
                        >
                          {status}
                        </span>
                        <span className="truncate text-[12px] font-medium text-vj-text">
                          {clip ? clip.name : 'Deleted clip'}
                        </span>
                        {!available && (
                          <span className="rounded border border-vj-warning-border bg-vj-warning-soft px-1.5 py-0.5 text-[9px] font-medium uppercase tracking-wide text-vj-warning-text">
                            missing
                          </span>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[11px] tabular-nums text-vj-text-muted">
                        <span className={status === 'ARMED' ? 'text-vj-primary-text' : ''}>
                          {timingLabel}
                        </span>
                        <span>· {cue.action === 'fade' ? 'Fade' : 'Cut'}</span>
                        {cue.loop && <span>· Loop</span>}
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        disabled={!cue.armed && !available}
                        onClick={() => onToggleArmCue(cue.id)}
                        className={`vj-icon-btn vj-icon-btn-sm ${
                          cue.armed && !cue.fired
                            ? 'text-vj-danger-text hover:text-vj-danger'
                            : 'text-vj-primary-text'
                        }`}
                        title={
                          cue.armed && !cue.fired
                            ? 'Cancel this timer'
                            : !available
                              ? "Cannot arm: this clip's file is missing or unavailable"
                              : 'Arm this timer'
                        }
                        aria-label={cue.armed && !cue.fired ? 'Cancel cue timer' : 'Arm cue timer'}
                      >
                        {cue.armed && !cue.fired ? (
                          <Square className="h-3 w-3" />
                        ) : (
                          <AlarmClock className="h-3.5 w-3.5" />
                        )}
                      </button>
                      <button
                        type="button"
                        disabled={!available}
                        onClick={() => onTestCue(cue.id)}
                        className="vj-icon-btn vj-icon-btn-sm"
                        title={
                          available
                            ? 'Test this cue now'
                            : "Cannot test: this clip's file is missing or unavailable"
                        }
                        aria-label="Test cue now"
                      >
                        <Play className="h-3 w-3" />
                      </button>
                      <button
                        type="button"
                        onClick={() => onEditCue(cue.id)}
                        className="vj-icon-btn vj-icon-btn-sm"
                        title="Edit cue"
                        aria-label="Edit cue"
                      >
                        <Pencil className="h-3 w-3" />
                      </button>
                      <button
                        type="button"
                        onClick={() => onDeleteCue(cue.id)}
                        className="vj-icon-btn vj-icon-btn-sm hover:text-vj-danger"
                        title="Delete cue"
                        aria-label="Delete cue"
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </div>
    </DialogFrame>
  );
}
