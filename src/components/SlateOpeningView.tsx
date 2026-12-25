import { useState } from 'react';
import { motion } from 'motion/react';
import {
  ArrowRight,
  Clapperboard,
  Clock,
  Film,
  PenLine,
  Sparkles,
  Trash2,
  Upload,
} from 'lucide-react';
import { DIRECTOR_EASE, SLATE_UNFOLD_VARIANTS } from '../lib/motion';
import type { ScreenplayProjectSummary } from '../types/cineforge';

const DURATION_OPTIONS = ['3分钟', '5分钟', '8分钟', '15分钟'];
const GENRE_OPTIONS = ['悬疑', '温情', '科幻', '都市', '黑色幽默', '治愈'];

const SAMPLE_SLATE = {
  title: '末班地铁的失物招领',
  duration: '8分钟',
  genres: ['温情', '悬疑'],
  concept:
    '深夜十一点四十，即将退休的地铁失物招领处值班员陈叔，在最后一天收到一只没有贴签的旧铁皮饭盒，里面夹着一张二十年前尚未寄出的车票与半截口琴。一名急匆匆赶来寻找蓝色双肩包的年轻女插画师林栖，无意间认出了饭盒底部的刻字。在末班车进站前的最后十二分钟里，两人围绕那封压在饭盒夹层里的信展开一段克制而温热的对话。',
};

export interface SlateOpeningViewProps {
  recentProjects: ScreenplayProjectSummary[];
  providerConnected: boolean;
  onStartAgent: (input: {
    title: string;
    duration: string;
    genres: string[];
    concept: string;
  }) => void;
  onStartManual: (input: {
    title: string;
    duration: string;
    genres: string[];
    concept: string;
  }) => Promise<void>;
  onOpenProject: (projectId: string) => void;
  onDeleteProject: (projectId: string, title: string) => Promise<void>;
  onImportArchive: () => void;
  onOpenPiModal: () => void;
}

function formatRelativeDate(iso: string): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return iso.slice(0, 10);
  const diffMin = Math.floor((Date.now() - ts) / 60000);
  if (diffMin < 1) return '刚刚';
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr} 小时前`;
  return new Date(ts).toLocaleDateString('zh-CN', { month: 'short', day: 'numeric' });
}

export function SlateOpeningView({
  recentProjects,
  providerConnected,
  onStartAgent,
  onStartManual,
  onOpenProject,
  onDeleteProject,
  onImportArchive,
  onOpenPiModal,
}: SlateOpeningViewProps) {
  const [title, setTitle] = useState('');
  const [duration, setDuration] = useState('8分钟');
  const [genres, setGenres] = useState<string[]>(['温情']);
  const [concept, setConcept] = useState('');
  const [creating, setCreating] = useState(false);

  const toggleGenre = (g: string) => {
    setGenres((prev) =>
      prev.includes(g) ? prev.filter((item) => item !== g) : [...prev.slice(-2), g]
    );
  };

  const canSubmit = concept.trim().length > 0 || title.trim().length > 0;

  const handleFillSample = () => {
    setTitle(SAMPLE_SLATE.title);
    setDuration(SAMPLE_SLATE.duration);
    setGenres(SAMPLE_SLATE.genres);
    setConcept(SAMPLE_SLATE.concept);
  };

  const handleManual = async () => {
    if (!canSubmit || creating) return;
    setCreating(true);
    try {
      await onStartManual({
        title: title.trim() || concept.trim().slice(0, 16) || '未命名短片',
        duration,
        genres,
        concept: concept.trim() || title.trim(),
      });
    } finally {
      setCreating(false);
    }
  };

  const handleAgent = () => {
    if (!providerConnected) {
      onOpenPiModal();
      return;
    }
    if (!canSubmit) {
      handleFillSample();
      return;
    }
    onStartAgent({
      title: title.trim() || concept.trim().slice(0, 16) || '未命名短片',
      duration,
      genres,
      concept: concept.trim() || title.trim(),
    });
  };

  return (
    <motion.main
      variants={SLATE_UNFOLD_VARIANTS}
      initial="initial"
      animate="animate"
      exit="exit"
      className="paper-grain relative flex-1 overflow-y-auto px-6 py-10 sm:py-14"
    >
      <div className="mx-auto flex w-full max-w-[780px] flex-col items-center">
        {/* Quiet editorial heading */}
        <div className="mb-8 text-center">
          <h1 className="font-display text-[32px] font-semibold tracking-tight text-[var(--color-ink)] sm:text-[36px]">
            立项开拍
          </h1>
          <p className="mt-2 text-[14px] text-[var(--color-ink-muted)]">
            写下一句话故事，让剧本、角色设定与镜头画幅在同一张导演联排桌上自然生长。
          </p>
        </div>

        {/* Clapperboard-inspired Opening Slate Card */}
        <section className="editorial-sheet w-full overflow-hidden rounded-[10px]">
          {/* Subtle top slate strip */}
          <div className="flex items-center justify-between border-b border-[var(--color-border)] bg-[var(--color-paper-muted)]/60 px-6 py-3">
            <div className="flex items-center gap-2 text-[12px] text-[var(--color-ink-muted)]">
              <Clapperboard className="h-3.5 w-3.5 text-[var(--color-accent)]" />
              <span>场记单 · 新项目</span>
            </div>
            <button
              type="button"
              onClick={handleFillSample}
              className="text-[12px] text-[var(--color-ink-muted)] transition-colors hover:text-[var(--color-accent)]"
            >
              填入示例故事
            </button>
          </div>

          <div className="space-y-6 p-6 sm:p-8">
            {/* Film Title */}
            <div>
              <label
                htmlFor="slate-title"
                className="block text-[12px] font-medium text-[var(--color-ink-muted)]"
              >
                片名
              </label>
              <input
                id="slate-title"
                type="text"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="例如：末班地铁的失物招领"
                className="mt-1.5 w-full border-b border-[var(--color-border)] bg-transparent pb-2 font-display text-[22px] font-medium text-[var(--color-ink)] placeholder:text-[var(--color-ink-muted)]/45 focus:border-[var(--color-accent)] focus:outline-none"
              />
            </div>

            {/* Duration & Genre row */}
            <div className="flex flex-col gap-5 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="mr-1 inline-flex items-center gap-1 text-[12px] text-[var(--color-ink-muted)]">
                  <Clock className="h-3.5 w-3.5" />
                  时长
                </span>
                {DURATION_OPTIONS.map((opt) => {
                  const active = duration === opt;
                  return (
                    <button
                      key={opt}
                      type="button"
                      onClick={() => setDuration(opt)}
                      className={`rounded-full px-3 py-1 text-[12px] transition-colors ${
                        active
                          ? 'bg-[var(--color-ink)] font-medium text-[var(--color-paper)]'
                          : 'bg-[var(--color-paper-muted)] text-[var(--color-ink-muted)] hover:text-[var(--color-ink)]'
                      }`}
                    >
                      {opt}
                    </button>
                  );
                })}
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                {GENRE_OPTIONS.map((g) => {
                  const active = genres.includes(g);
                  return (
                    <button
                      key={g}
                      type="button"
                      onClick={() => toggleGenre(g)}
                      className={`rounded-full border px-2.5 py-0.5 text-[11.5px] transition-colors ${
                        active
                          ? 'border-[var(--color-accent)] bg-[var(--color-accent-soft)] font-medium text-[var(--color-accent)]'
                          : 'border-[var(--color-border)] text-[var(--color-ink-muted)] hover:border-[var(--color-border-strong)] hover:text-[var(--color-ink)]'
                      }`}
                    >
                      {g}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* One-line / Concept Story */}
            <div>
              <label
                htmlFor="slate-concept"
                className="block text-[12px] font-medium text-[var(--color-ink-muted)]"
              >
                一句话故事或核心灵感
              </label>
              <textarea
                id="slate-concept"
                rows={4}
                value={concept}
                onChange={(e) => setConcept(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                    e.preventDefault();
                    handleAgent();
                  }
                }}
                placeholder="深夜的地铁末班站台，两个陌生人因为一只没有贴签的旧饭盒停住了脚步…"
                className="script-body mt-2 w-full resize-none rounded-[6px] border border-[var(--color-border)] bg-[var(--color-paper)]/60 p-3.5 text-[14.5px] leading-[1.75] text-[var(--color-ink)] placeholder:text-[var(--color-ink-muted)]/50 focus:border-[var(--color-accent)] focus:outline-none"
              />
            </div>

            {/* Actions */}
            <div className="flex flex-col-reverse items-stretch justify-between gap-3 pt-1 sm:flex-row sm:items-center">
              <button
                type="button"
                onClick={onImportArchive}
                className="inline-flex items-center justify-center gap-1.5 rounded-[6px] px-2 py-2 text-[12.5px] text-[var(--color-ink-muted)] transition-colors hover:text-[var(--color-ink)]"
              >
                <Upload className="h-3.5 w-3.5" />
                导入已有工程归档
              </button>

              <div className="flex flex-wrap items-center justify-end gap-2.5">
                <button
                  type="button"
                  onClick={() => void handleManual()}
                  disabled={!canSubmit || creating}
                  className="inline-flex h-10 items-center justify-center gap-1.5 rounded-[6px] border border-[var(--color-border-strong)] bg-[var(--color-surface)] px-4 text-[13px] font-medium text-[var(--color-ink)] transition-colors hover:bg-[var(--color-paper-muted)] disabled:cursor-not-allowed disabled:opacity-45"
                >
                  <PenLine className="h-3.5 w-3.5" />
                  {creating ? '立项中…' : '先写第一场'}
                </button>
                <motion.button
                  type="button"
                  whileTap={{ scale: 0.985 }}
                  onClick={handleAgent}
                  className="inline-flex h-10 items-center justify-center gap-2 rounded-[6px] bg-[var(--color-accent)] px-5 text-[13px] font-medium text-white shadow-sm transition-colors hover:bg-[var(--color-accent-hover)]"
                >
                  <Sparkles className="h-3.5 w-3.5" />
                  <span>{providerConnected ? '一键制片 · 开拍' : '连接模型并开拍'}</span>
                  <ArrowRight className="h-3.5 w-3.5" />
                </motion.button>
              </div>
            </div>
          </div>
        </section>

        {/* Recent Works Folio Strip */}
        {recentProjects.length > 0 && (
          <section className="mt-10 w-full">
            <div className="mb-3 flex items-center justify-between px-1">
              <h2 className="text-[12.5px] font-medium text-[var(--color-ink-muted)]">
                近期作品
              </h2>
              <span className="font-mono-tabular text-[11.5px] text-[var(--color-ink-muted)]">
                {recentProjects.length} 部
              </span>
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 md:grid-cols-3">
              {recentProjects.map((proj, idx) => {
                const displayTitle =
                  proj.name || proj.concept?.slice(0, 18) || '未命名剧本';
                return (
                  <motion.div
                    key={proj.projectId}
                    initial={{ opacity: 0, y: 10 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{
                      duration: 0.34,
                      delay: Math.min(idx * 0.05, 0.25),
                      ease: DIRECTOR_EASE,
                    }}
                    className="group relative flex flex-col justify-between rounded-[8px] border border-[var(--color-border)] bg-[var(--color-surface)] p-4 text-left transition-colors hover:border-[var(--color-border-strong)]"
                  >
                    <button
                      type="button"
                      onClick={() => onOpenProject(proj.projectId)}
                      className="flex flex-1 flex-col text-left"
                    >
                      <div className="flex items-center justify-between gap-2 text-[11px] text-[var(--color-ink-muted)]">
                        <span className="inline-flex items-center gap-1">
                          <Film className="h-3 w-3 text-[var(--color-accent)] opacity-80" />
                          手稿
                        </span>
                        <span className="font-mono-tabular">
                          {formatRelativeDate(proj.updatedAt)}
                        </span>
                      </div>
                      <h3 className="mt-2.5 line-clamp-1 font-display text-[16px] font-semibold text-[var(--color-ink)]">
                        {displayTitle}
                      </h3>
                      <p className="mt-1.5 line-clamp-2 text-[12px] leading-relaxed text-[var(--color-ink-muted)]">
                        {proj.concept || '点击进入导演联排桌继续创作'}
                      </p>
                    </button>

                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        void onDeleteProject(proj.projectId, displayTitle);
                      }}
                      className="absolute bottom-3 right-3 rounded-[4px] p-1 text-[var(--color-ink-muted)] opacity-0 transition-opacity hover:bg-[var(--color-danger-soft)] hover:text-[var(--color-danger)] group-hover:opacity-100"
                      title="删除项目"
                      aria-label={`删除 ${displayTitle}`}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </motion.div>
                );
              })}
            </div>
          </section>
        )}
      </div>
    </motion.main>
  );
}
