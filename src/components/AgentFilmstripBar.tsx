import { useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  AlertCircle,
  CheckCircle2,
  RotateCcw,
  Square,
  X,
} from 'lucide-react';
import {
  DirectorApprovalStamp,
  DIRECTOR_EASE,
  FILMSTRIP_VARIANTS,
  FilmSprocketPulse,
  MODAL_VARIANTS,
} from '../lib/motion';
import type { AgentStageId } from '../types/cineforge';

export type AgentStageStatus =
  | 'pending'
  | 'running'
  | 'reworking'
  | 'awaiting_approval'
  | 'done'
  | 'aborted'
  | 'error';

export interface PendingApprovalState {
  stage: AgentStageId;
  attempt: number;
  output: unknown;
  review?: Record<string, unknown> | null;
}

export interface AgentFilmstripBarProps {
  visible: boolean;
  isRunning: boolean;
  stageStatuses: Record<AgentStageId, AgentStageStatus>;
  statusMessage: string;
  reworkCount: number;
  errorMessage: string | null;
  pendingApproval: PendingApprovalState | null;
  onApprove: (approved: boolean, feedback?: string) => void;
  onAbort: () => void;
  onDismiss: () => void;
}

const STAGES: Array<{ id: AgentStageId; label: string }> = [
  { id: 'script', label: '剧本初稿' },
  { id: 'review', label: '评审返工' },
  { id: 'assets', label: '视觉资产' },
  { id: 'storyboard', label: 'Seedance 分镜' },
  { id: 'media_prompts', label: '画面提示词' },
];

function formatApprovalPreview(output: unknown): string {
  if (typeof output === 'string') return output;
  if (output == null) return '';
  try {
    return JSON.stringify(output, null, 2);
  } catch {
    return String(output);
  }
}

export function AgentFilmstripBar({
  visible,
  isRunning,
  stageStatuses,
  statusMessage,
  reworkCount,
  errorMessage,
  pendingApproval,
  onApprove,
  onAbort,
  onDismiss,
}: AgentFilmstripBarProps) {
  const [feedback, setFeedback] = useState('');
  const [stampVisible, setStampVisible] = useState(false);

  const handleSignOff = () => {
    setStampVisible(true);
    window.setTimeout(() => {
      setStampVisible(false);
      setFeedback('');
      onApprove(true);
    }, 680);
  };

  const handleReject = () => {
    onApprove(false, feedback.trim() || '请增强戏剧张力与电影镜头感后重写。');
    setFeedback('');
  };

  const reviewScore =
    pendingApproval?.review && typeof pendingApproval.review.score === 'number'
      ? pendingApproval.review.score
      : null;

  return (
    <>
      <AnimatePresence>
        {visible && (
          <motion.div
            variants={FILMSTRIP_VARIANTS}
            initial="initial"
            animate="animate"
            exit="exit"
            className="no-print overflow-hidden border-b border-[var(--color-border)] bg-[var(--color-surface)]"
          >
            <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-2.5">
              {/* 5-Stage Filmstrip Progress */}
              <div className="flex flex-wrap items-center gap-1.5">
                {STAGES.map((stage, idx) => {
                  const st = stageStatuses[stage.id];
                  const isActive = st === 'running' || st === 'reworking' || st === 'awaiting_approval';
                  const isDone = st === 'done';
                  return (
                    <div key={stage.id} className="flex items-center gap-1.5">
                      <span
                        className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11.5px] transition-colors ${
                          isDone
                            ? 'bg-[var(--color-ok-soft)] text-[var(--color-ok)]'
                            : st === 'awaiting_approval'
                              ? 'bg-[var(--color-accent-soft)] font-medium text-[var(--color-accent)]'
                              : isActive
                                ? 'bg-[var(--color-ink)] text-[var(--color-paper)]'
                                : st === 'error'
                                  ? 'bg-[var(--color-danger-soft)] text-[var(--color-danger)]'
                                  : 'bg-[var(--color-paper-muted)] text-[var(--color-ink-muted)]'
                        }`}
                      >
                        {isDone ? (
                          <CheckCircle2 className="h-3 w-3" />
                        ) : st === 'running' || st === 'reworking' ? (
                          <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-current" />
                        ) : st === 'error' ? (
                          <AlertCircle className="h-3 w-3" />
                        ) : null}
                        <span>{stage.label}</span>
                      </span>
                      {idx < STAGES.length - 1 && (
                        <span className="h-px w-2.5 bg-[var(--color-border-strong)]" aria-hidden />
                      )}
                    </div>
                  );
                })}
              </div>

              {/* Status & Actions */}
              <div className="flex items-center gap-2.5 text-[12px]">
                {isRunning && <FilmSprocketPulse />}
                <span className="max-w-[260px] truncate text-[var(--color-ink-muted)]">
                  {errorMessage || statusMessage || (reworkCount > 0 ? `已自动返工 ${reworkCount} 次` : '')}
                </span>

                {isRunning ? (
                  <button
                    type="button"
                    onClick={onAbort}
                    className="inline-flex h-6 items-center gap-1 rounded-[4px] bg-[var(--color-danger-soft)] px-2 text-[11px] font-medium text-[var(--color-danger)] hover:opacity-90"
                  >
                    <Square className="h-2.5 w-2.5 fill-current" />
                    中止
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={onDismiss}
                    className="inline-flex h-6 w-6 items-center justify-center rounded-[4px] text-[var(--color-ink-muted)] hover:bg-[var(--color-paper-muted)] hover:text-[var(--color-ink)]"
                    aria-label="收起审片条"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Director Approval Gate Modal with Vermilion Stamp */}
      <AnimatePresence>
        {pendingApproval && (
          <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.2 }}
              className="absolute inset-0 bg-black/35 backdrop-blur-[3px]"
            />
            <motion.div
              variants={MODAL_VARIANTS}
              initial="initial"
              animate="animate"
              exit="exit"
              className="glass-panel relative z-10 flex max-h-[82vh] w-full max-w-[680px] flex-col overflow-hidden rounded-[12px] border border-[var(--color-border-strong)] shadow-2xl"
            >
              {/* Stamp impact overlay */}
              <AnimatePresence>
                {stampVisible && (
                  <motion.div
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={{ opacity: 0 }}
                    transition={{ duration: 0.16, ease: DIRECTOR_EASE }}
                    className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center bg-[var(--color-paper)]/65 backdrop-blur-[2px]"
                  >
                    <DirectorApprovalStamp
                      label="已准拍"
                      sublabel={`第 ${pendingApproval.attempt} 稿`}
                    />
                  </motion.div>
                )}
              </AnimatePresence>

              <div className="flex items-center justify-between border-b border-[var(--color-border)] px-6 py-4">
                <div>
                  <h3 className="font-display text-[19px] font-semibold text-[var(--color-ink)]">
                    导演审片签字 · {STAGES.find((s) => s.id === pendingApproval.stage)?.label}
                  </h3>
                  <p className="mt-0.5 text-[12px] text-[var(--color-ink-muted)]">
                    第 {pendingApproval.attempt} 轮产出已完成，确认后将推进至下一阶段。
                  </p>
                </div>
                {reviewScore !== null && (
                  <span
                    className={`rounded-full px-3 py-1 font-mono-tabular text-[12px] font-medium ${
                      reviewScore >= 80
                        ? 'bg-[var(--color-ok-soft)] text-[var(--color-ok)]'
                        : 'bg-[var(--color-warn-soft)] text-[var(--color-warn)]'
                    }`}
                  >
                    质检 {reviewScore} 分
                  </span>
                )}
              </div>

              <div className="flex-1 overflow-y-auto px-6 py-5">
                <pre className="whitespace-pre-wrap rounded-[8px] border border-[var(--color-border)] bg-[var(--color-paper)]/80 p-4 font-display text-[13.5px] leading-[1.85] text-[var(--color-ink)]">
                  {formatApprovalPreview(pendingApproval.output)}
                </pre>
              </div>

              <div className="space-y-3 border-t border-[var(--color-border)] bg-[var(--color-paper)]/60 px-6 py-4">
                <input
                  type="text"
                  value={feedback}
                  onChange={(e) => setFeedback(e.target.value)}
                  placeholder="如需打回重写，可写下具体导演意见（选填）…"
                  className="h-9 w-full rounded-[6px] border border-[var(--color-border)] bg-[var(--color-surface)] px-3 text-[12.5px] text-[var(--color-ink)] placeholder:text-[var(--color-ink-muted)]/60 focus:border-[var(--color-accent)] focus:outline-none"
                />
                <div className="flex items-center justify-end gap-2.5">
                  <button
                    type="button"
                    disabled={stampVisible}
                    onClick={handleReject}
                    className="inline-flex h-9 items-center gap-1.5 rounded-[6px] border border-[var(--color-border-strong)] bg-[var(--color-surface)] px-4 text-[12.5px] text-[var(--color-ink)] transition-colors hover:bg-[var(--color-paper-muted)] disabled:opacity-45"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    打回重写
                  </button>
                  <motion.button
                    type="button"
                    whileTap={{ scale: 0.97 }}
                    disabled={stampVisible}
                    onClick={handleSignOff}
                    className="inline-flex h-9 items-center gap-1.5 rounded-[6px] bg-[var(--color-accent)] px-5 text-[12.5px] font-medium text-white transition-colors hover:bg-[var(--color-accent-hover)] disabled:opacity-65"
                  >
                    <CheckCircle2 className="h-3.5 w-3.5" />
                    批准放行
                  </motion.button>
                </div>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>
    </>
  );
}
