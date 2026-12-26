import { useState } from 'react';
import { motion } from 'motion/react';
import {
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Film,
  Image as ImageIcon,
  Maximize2,
  RefreshCw,
  Video,
} from 'lucide-react';
import { isPlayable } from '../lib/media';
import { DarkroomMediaFrame, FilmSprocketPulse, SHOT_ITEM_VARIANTS } from '../lib/motion';
import type { MediaGenerationRecord, ShotCardData } from '../types/cineforge';
import { VideoPlayer } from './VideoPlayer';

export interface ShotCardProps {
  shot: ShotCardData;
  mediaRecords: MediaGenerationRecord[];
  freshMediaIds: Set<string>;
  generatingImage: boolean;
  generatingVideo: boolean;
  onGenerateImage: (shot: ShotCardData) => void;
  /** firstFrame is the data URL of the image the video starts from, if any */
  onGenerateVideo: (shot: ShotCardData, firstFrame: string | null) => void;
  onCancelMedia: (shot: ShotCardData, kind: 'image' | 'video') => void;
  onUpdateCopyArea: (unitIndex: number, nextCopy: string) => void;
  onRewriteShot: (shot: ShotCardData) => void;
  onPreviewMedia: (record: MediaGenerationRecord) => void;
  onCopyPrompt: (text: string) => void;
  hasImageConfig: boolean;
  hasVideoConfig: boolean;
  onOpenEngineConfig: () => void;
}

function GenerationProgress({ label, onCancel }: { label: string; onCancel: () => void }) {
  return (
    <div className="inline-flex items-center gap-2 rounded-full border border-[var(--color-border)] bg-[var(--color-surface)]/92 py-1 pl-2.5 pr-1 text-[11.5px] text-[var(--color-ink)]">
      <FilmSprocketPulse label={label} />
      <span>{label}</span>
      <button
        type="button"
        onClick={onCancel}
        className="rounded-full px-2 py-0.5 text-[var(--color-ink-muted)] transition-colors hover:bg-[var(--color-paper-muted)] hover:text-[var(--color-ink)]"
      >
        取消
      </button>
    </div>
  );
}

export function ShotCard({
  shot,
  mediaRecords,
  freshMediaIds,
  generatingImage,
  generatingVideo,
  onGenerateImage,
  onGenerateVideo,
  onCancelMedia,
  onUpdateCopyArea,
  onRewriteShot,
  onPreviewMedia,
  onCopyPrompt,
  hasImageConfig,
  hasVideoConfig,
  onOpenEngineConfig,
}: ShotCardProps) {
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const [selectedMediaIdx, setSelectedMediaIdx] = useState(0);
  const [useFirstFrame, setUseFirstFrame] = useState(true);

  const completedMedia = mediaRecords.filter(isPlayable);
  const activeMedia =
    completedMedia[Math.min(selectedMediaIdx, Math.max(0, completedMedia.length - 1))] ||
    null;
  const isFresh = activeMedia ? freshMediaIds.has(activeMedia.id) : false;
  // The image on screen, else the newest one
  const firstFrame =
    [activeMedia, ...completedMedia].find((m) => m?.kind === 'image')?.dataUrl ?? null;

  const progress = (
    <div className="flex flex-col items-start gap-1.5">
      {generatingImage && (
        <GenerationProgress label="正在生成首帧…" onCancel={() => onCancelMedia(shot, 'image')} />
      )}
      {generatingVideo && (
        <GenerationProgress label="正在生成视频…" onCancel={() => onCancelMedia(shot, 'video')} />
      )}
    </div>
  );

  const handleCopy = () => {
    if (!shot.copyArea.trim()) return;
    onCopyPrompt(shot.copyArea);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  };

  return (
    <motion.article
      variants={SHOT_ITEM_VARIANTS}
      layout="position"
      className="editorial-card overflow-hidden rounded-[8px] transition-colors hover:border-[var(--color-border-strong)]"
    >
      {/* 16:9 Cinema Frame Viewport */}
      <div className="relative aspect-video w-full overflow-hidden bg-[var(--color-paper-muted)]">
        {activeMedia ? (
          <DarkroomMediaFrame isFresh={isFresh} className="h-full w-full">
            {activeMedia.kind === 'video' ? (
              <VideoPlayer
                record={activeMedia}
                controls
                playsInline
                className="h-full w-full object-cover"
              />
            ) : (
              <img
                src={activeMedia.dataUrl || ''}
                alt={shot.title}
                className="h-full w-full object-cover"
              />
            )}

            {/* Overlay actions */}
            <div className="absolute right-2.5 top-2.5 flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => onPreviewMedia(activeMedia)}
                className="inline-flex h-7 w-7 items-center justify-center rounded-full bg-black/55 text-white backdrop-blur-sm transition-colors hover:bg-black/75"
                title="放大预览"
              >
                <Maximize2 className="h-3.5 w-3.5" />
              </button>
            </div>

            <div className="absolute left-2.5 top-10">{progress}</div>

            {/* Multiple version dots */}
            {completedMedia.length > 1 && (
              <div className="absolute bottom-2.5 left-1/2 flex -translate-x-1/2 items-center gap-1.5 rounded-full bg-black/45 px-2 py-1 backdrop-blur-sm">
                {completedMedia.map((m, idx) => (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => setSelectedMediaIdx(idx)}
                    className={`h-1.5 rounded-full transition-all ${
                      idx === selectedMediaIdx ? 'w-4 bg-white' : 'w-1.5 bg-white/50 hover:bg-white/80'
                    }`}
                    aria-label={`切换到第 ${idx + 1} 版画面`}
                  />
                ))}
              </div>
            )}
          </DarkroomMediaFrame>
        ) : (
          <div className="flex h-full w-full flex-col items-center justify-center gap-3 bg-gradient-to-b from-[var(--color-paper-muted)]/60 to-[var(--color-paper-muted)]/95 px-4 pb-3 pt-9 text-center">
            {generatingImage || generatingVideo ? (
              progress
            ) : (
              <>
                <Film className="h-5 w-5 text-[var(--color-ink-muted)]/45" />
                <p className="line-clamp-2 max-w-[260px] text-[12px] leading-relaxed text-[var(--color-ink-muted)]">
                  {shot.summary || '尚未生成画面，可直接生成首帧或视频'}
                </p>
                <div className="flex flex-wrap items-center justify-center gap-2">
                  <button
                    type="button"
                    onClick={() =>
                      hasImageConfig ? onGenerateImage(shot) : onOpenEngineConfig()
                    }
                    className="inline-flex h-7 items-center gap-1.5 rounded-full border border-[var(--color-border-strong)] bg-[var(--color-surface)] px-3 text-[11.5px] font-medium text-[var(--color-ink)] transition-colors hover:border-[var(--color-accent)] hover:text-[var(--color-accent)]"
                  >
                    <ImageIcon className="h-3 w-3" />
                    {hasImageConfig ? '生成首帧' : '配置生图'}
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      hasVideoConfig ? onGenerateVideo(shot, null) : onOpenEngineConfig()
                    }
                    className="inline-flex h-7 items-center gap-1.5 rounded-full border border-[var(--color-border)] bg-[var(--color-surface)]/85 px-3 text-[11.5px] text-[var(--color-ink-muted)] transition-colors hover:border-[var(--color-accent)] hover:text-[var(--color-accent)]"
                  >
                    <Video className="h-3 w-3" />
                    {hasVideoConfig ? '生成视频' : '配置视频'}
                  </button>
                </div>
              </>
            )}
          </div>
        )}

        {/* Corner shot badge */}
        <div className="pointer-events-none absolute left-2.5 top-2.5 flex items-center gap-1.5">
          <span className="rounded-[4px] bg-[var(--color-ink)]/78 px-2 py-0.5 font-mono-tabular text-[10.5px] font-medium text-[var(--color-paper)] backdrop-blur-sm">
            镜 {String(shot.unitIndex + 1).padStart(2, '0')}
          </span>
          <span className="rounded-[4px] bg-[var(--color-surface)]/85 px-1.5 py-0.5 font-mono-tabular text-[10.5px] text-[var(--color-ink)] backdrop-blur-sm">
            {shot.durationSec}s
          </span>
        </div>
      </div>

      {/* Shot Meta + Prompt Copy Area */}
      <div className="p-3.5">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <h4 className="truncate font-display text-[14.5px] font-semibold text-[var(--color-ink)]">
              {shot.title}
            </h4>
            <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[11.5px] text-[var(--color-ink-muted)]">
              <span>{shot.sceneType}</span>
              <span>{shot.subShotCount} 个子镜</span>
              {shot.status === 'running' && (
                <span className="inline-flex items-center gap-1 text-[var(--color-accent)]">
                  <FilmSprocketPulse />
                  重写中
                </span>
              )}
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {activeMedia && (
              <>
                <button
                  type="button"
                  onClick={() =>
                    hasImageConfig ? onGenerateImage(shot) : onOpenEngineConfig()
                  }
                  disabled={generatingImage}
                  className="inline-flex h-7 w-7 items-center justify-center rounded-[5px] text-[var(--color-ink-muted)] transition-colors hover:bg-[var(--color-paper-muted)] hover:text-[var(--color-ink)] disabled:opacity-40"
                  title="生成首帧"
                >
                  <ImageIcon className="h-3.5 w-3.5" />
                </button>
                {firstFrame && (
                  <button
                    type="button"
                    onClick={() => setUseFirstFrame((prev) => !prev)}
                    className="inline-flex h-7 items-center rounded-[5px] px-1.5 text-[11px] text-[var(--color-ink-muted)] transition-colors hover:bg-[var(--color-paper-muted)] hover:text-[var(--color-ink)]"
                    title={
                      useFirstFrame
                        ? '生成视频时以首帧图开头，点击改为只用提示词'
                        : '生成视频时只用提示词，点击改为以首帧图开头'
                    }
                  >
                    {useFirstFrame ? '首帧驱动' : '纯文生'}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() =>
                    hasVideoConfig
                      ? onGenerateVideo(shot, useFirstFrame ? firstFrame : null)
                      : onOpenEngineConfig()
                  }
                  disabled={generatingVideo}
                  className="inline-flex h-7 w-7 items-center justify-center rounded-[5px] text-[var(--color-ink-muted)] transition-colors hover:bg-[var(--color-paper-muted)] hover:text-[var(--color-ink)] disabled:opacity-40"
                  title="生成视频"
                >
                  <Video className="h-3.5 w-3.5" />
                </button>
              </>
            )}
            <button
              type="button"
              onClick={() => onRewriteShot(shot)}
              disabled={shot.status === 'running'}
              className="inline-flex h-7 w-7 items-center justify-center rounded-[5px] text-[var(--color-ink-muted)] transition-colors hover:bg-[var(--color-paper-muted)] hover:text-[var(--color-ink)] disabled:opacity-40"
              title="重写此镜提示词"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${shot.status === 'running' ? 'animate-spin' : ''}`} />
            </button>
            <button
              type="button"
              onClick={handleCopy}
              className={`inline-flex h-7 items-center gap-1 rounded-[5px] px-2 text-[11.5px] transition-colors ${
                copied
                  ? 'bg-[var(--color-ok-soft)] text-[var(--color-ok)]'
                  : 'text-[var(--color-ink-muted)] hover:bg-[var(--color-paper-muted)] hover:text-[var(--color-ink)]'
              }`}
              title="复制提示词"
            >
              {copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
              <span>{copied ? '已复制' : '复制提示词'}</span>
            </button>
          </div>
        </div>

        {/* Editable Prompt Area */}
        <div className="mt-2.5">
          {expanded ? (
            <textarea
              rows={5}
              value={shot.copyArea}
              onChange={(e) => onUpdateCopyArea(shot.unitIndex, e.target.value)}
              className="w-full resize-y rounded-[5px] border border-[var(--color-border)] bg-[var(--color-paper)]/70 p-2.5 text-[12.5px] leading-relaxed text-[var(--color-ink)] focus:border-[var(--color-accent)] focus:outline-none"
            />
          ) : (
            <div
              onClick={() => setExpanded(true)}
              className="group/prompt cursor-text rounded-[5px] bg-[var(--color-paper-muted)]/55 px-2.5 py-2 transition-colors hover:bg-[var(--color-paper-muted)]/80"
            >
              <p className="line-clamp-2 text-[12px] leading-relaxed text-[var(--color-ink-muted)] transition-colors group-hover/prompt:text-[var(--color-ink)]">
                {shot.copyArea || '点击输入或使用 AI 生成本镜头提示词…'}
              </p>
            </div>
          )}
          <button
            type="button"
            onClick={() => setExpanded((prev) => !prev)}
            className="mt-1 inline-flex items-center gap-1 text-[11px] text-[var(--color-ink-muted)] transition-colors hover:text-[var(--color-ink)]"
          >
            {expanded ? (
              <>
                <ChevronUp className="h-3 w-3" />
                收起提示词
              </>
            ) : (
              <>
                <ChevronDown className="h-3 w-3" />
                展开并编辑提示词
              </>
            )}
          </button>
          {expanded && shot.noteArea.trim() && (
            <p className="mt-1.5 whitespace-pre-wrap break-words text-[11.5px] leading-relaxed text-[var(--color-ink-muted)]">
              {shot.noteArea}
            </p>
          )}
        </div>
      </div>
    </motion.article>
  );
}
