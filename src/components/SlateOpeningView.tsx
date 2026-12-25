import { useEffect, useState } from 'react';
import { motion } from 'motion/react';
import {
  ArrowRight,
  Trash2,
  Upload,
} from 'lucide-react';
import {
  DIRECTOR_EASE,
  FilmSprocketPulse,
  SLATE_UNFOLD_VARIANTS,
} from '../lib/motion';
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
  prefillProject?: { projectId: string; title: string; concept: string } | null;
  providerConnected: boolean;
  isGeneratingScript: boolean;
  onGenerateScript: (input: {
    projectId?: string;
    title: string;
    duration: string;
    genres: string[];
    concept: string;
  }) => Promise<void>;
  onStartAgent: (input: {
    title: string;
    duration: string;
    genres: string[];
    concept: string;
  }) => void;
  onStartManual: (input: {
    projectId?: string;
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
  prefillProject = null,
  providerConnected,
  isGeneratingScript,
  onGenerateScript,
  onStartAgent,
  onStartManual,
  onOpenProject,
  onDeleteProject,
  onImportArchive,
  onOpenPiModal,
}: SlateOpeningViewProps) {
  const [title, setTitle] = useState(prefillProject?.title ?? '');
  const [duration, setDuration] = useState('8分钟');
  const [genres, setGenres] = useState<string[]>(['温情']);
  const [concept, setConcept] = useState(prefillProject?.concept ?? '');
  const [creatingManual, setCreatingManual] = useState(false);

  const prefillId = prefillProject?.projectId ?? null;
  const prefillTitle = prefillProject?.title ?? '';
  const prefillConcept = prefillProject?.concept ?? '';

  useEffect(() => {
    if (prefillId) {
      setTitle(prefillTitle);
      setConcept(prefillConcept);
    } else {
      setTitle('');
      setConcept('');
    }
  }, [prefillId, prefillTitle, prefillConcept]);

  const toggleGenre = (g: string) => {
    setGenres((prev) =>
      prev.includes(g) ? prev.filter((item) => item !== g) : [...prev.slice(-2), g]
    );
  };

  const canSubmit = concept.trim().length > 0 || title.trim().length > 0;
  const busy = isGeneratingScript || creatingManual;

  const buildPayload = () => ({
    title: title.trim() || concept.trim().slice(0, 16) || '未命名故事',
    duration,
    genres,
    concept: concept.trim() || title.trim(),
  });

  const handleFillSample = () => {
    setTitle(SAMPLE_SLATE.title);
    setDuration(SAMPLE_SLATE.duration);
    setGenres(SAMPLE_SLATE.genres);
    setConcept(SAMPLE_SLATE.concept);
  };

  const handleGenerate = async () => {
    if (busy) return;
    if (!providerConnected) {
      onOpenPiModal();
      return;
    }
    if (!canSubmit) {
      handleFillSample();
      return;
    }
    await onGenerateScript({
      ...(prefillId ? { projectId: prefillId } : {}),
      ...buildPayload(),
    });
  };

  const handleAgent = () => {
    if (busy) return;
    if (!providerConnected) {
      onOpenPiModal();
      return;
    }
    if (!canSubmit) {
      handleFillSample();
      return;
    }
    onStartAgent(buildPayload());
  };

  const handleManual = async () => {
    if (busy || !canSubmit) return;
    setCreatingManual(true);
    try {
      await onStartManual({
        ...(prefillId ? { projectId: prefillId } : {}),
        ...buildPayload(),
      });
    } finally {
      setCreatingManual(false);
    }
  };

  return (
    <motion.main
      variants={SLATE_UNFOLD_VARIANTS}
      initial="initial"
      animate="animate"
      exit="exit"
      className="paper-grain relative flex-1 overflow-y-auto px-6 py-12 sm:py-16"
    >
      <div className="mx-auto flex w-full max-w-[680px] flex-col items-center">
        {/* Serene centered heading */}
        <div className="mb-9 text-center">
          <h1 className="font-display text-[30px] font-semibold tracking-tight text-[var(--color-ink)] sm:text-[36px]">
            你想拍一个什么故事？
          </h1>
          <p className="mt-2.5 text-[14px] leading-relaxed text-[var(--color-ink-muted)]">
            写下一句话灵感，先生成剧本，再慢慢打磨角色与分镜。
          </p>
        </div>

        {/* Calm writing sheet */}
        <section className="editorial-sheet w-full rounded-[12px] p-6 sm:p-8">
          <div className="space-y-6">
            {/* Title */}
            <div>
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor="slate-title"
                  className="text-[12px] font-medium text-[var(--color-ink-muted)]"
                >
                  片名（可选）
                </label>
                <button
                  type="button"
                  onClick={handleFillSample}
                  className="text-[12px] text-[var(--color-ink-muted)] transition-colors hover:text-[var(--color-accent)]"
                >
                  填入示例故事
                </button>
              </div>
              <input
                id="slate-title"
                type="text"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="例如：末班地铁的失物招领"
                className="mt-1.5 w-full border-b border-[var(--color-border)] bg-transparent pb-2 font-display text-[21px] font-medium text-[var(--color-ink)] placeholder:text-[var(--color-ink-muted)]/40 transition-colors focus:border-[var(--color-border-strong)]"
              />
            </div>

            {/* Concept textarea */}
            <div>
              <label
                htmlFor="slate-concept"
                className="block text-[12px] font-medium text-[var(--color-ink-muted)]"
              >
                故事梗概或一句话灵感
              </label>
              <textarea
                id="slate-concept"
                rows={4}
                value={concept}
                onChange={(e) => setConcept(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                    e.preventDefault();
                    void handleGenerate();
                  }
                }}
                placeholder="深夜的末班地铁站台，两个陌生人因为一只没有贴签的旧饭盒停住了脚步……"
                className="script-body mt-2 w-full resize-none rounded-[8px] border border-[var(--color-border)] bg-[var(--color-paper)]/65 px-4 py-3 text-[15px] leading-[1.75] text-[var(--color-ink)] placeholder:text-[var(--color-ink-muted)]/45 transition-colors focus:border-[var(--color-border-strong)] focus:bg-[var(--color-paper)]"
              />
            </div>

            {/* Duration pills & subtle genre chips */}
            <div className="flex flex-col gap-3.5 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex flex-wrap items-center gap-1.5">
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
                          ? 'border-[var(--color-accent)]/60 bg-[var(--color-accent-soft)] font-medium text-[var(--color-accent)]'
                          : 'border-transparent bg-[var(--color-paper-muted)]/60 text-[var(--color-ink-muted)] hover:text-[var(--color-ink)]'
                      }`}
                    >
                      {g}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Single clear hierarchy actions */}
            <div className="flex flex-col items-center gap-3.5 pt-2">
              <motion.button
                type="button"
                whileTap={{ scale: 0.985 }}
                disabled={busy}
                onClick={() => void handleGenerate()}
                className="inline-flex h-11 w-full items-center justify-center gap-2 rounded-[8px] bg-[var(--color-accent)] px-6 text-[14px] font-medium text-white transition-colors hover:bg-[var(--color-accent-hover)] disabled:cursor-not-allowed disabled:opacity-65 sm:w-auto sm:min-w-[200px]"
              >
                {isGeneratingScript ? (
                  <>
                    <FilmSprocketPulse className="[&>span]:!bg-white" />
                    <span>生成中…</span>
                  </>
                ) : (
                  <>
                    <span>{providerConnected ? '开始生成剧本' : '连接模型并开始'}</span>
                    <ArrowRight className="h-4 w-4" />
                  </>
                )}
              </motion.button>

              <div className="flex flex-wrap items-center justify-center gap-x-5 gap-y-2 text-[12.5px] text-[var(--color-ink-muted)]">
                <button
                  type="button"
                  disabled={busy}
                  onClick={handleAgent}
                  className="transition-colors hover:text-[var(--color-ink)] disabled:opacity-45"
                >
                  一步生成全片（剧本 + 角色 + 分镜）
                </button>
                <span className="h-3 w-px bg-[var(--color-border-strong)]/70" aria-hidden />
                <button
                  type="button"
                  disabled={busy || !canSubmit}
                  onClick={() => void handleManual()}
                  className="transition-colors hover:text-[var(--color-ink)] disabled:cursor-not-allowed disabled:opacity-40"
                >
                  {creatingManual ? '正在打开…' : '自己直接写'}
                </button>
              </div>
            </div>
          </div>
        </section>

        {/* Quiet recent works strip */}
        <section className="mt-12 w-full">
          {recentProjects.length > 0 ? (
            <>
              <div className="mb-3 flex items-center justify-between px-1">
                <h2 className="text-[12.5px] font-medium text-[var(--color-ink-muted)]">
                  近期作品
                </h2>
                <button
                  type="button"
                  onClick={onImportArchive}
                  className="inline-flex items-center gap-1 text-[12px] text-[var(--color-ink-muted)] transition-colors hover:text-[var(--color-ink)]"
                >
                  <Upload className="h-3 w-3" />
                  导入归档
                </button>
              </div>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                {recentProjects.map((proj, idx) => {
                  const displayTitle =
                    proj.name || proj.concept?.slice(0, 18) || '未命名故事';
                  return (
                    <motion.div
                      key={proj.projectId}
                      initial={{ opacity: 0, y: 8 }}
                      animate={{ opacity: 1, y: 0 }}
                      transition={{
                        duration: 0.3,
                        delay: Math.min(idx * 0.04, 0.2),
                        ease: DIRECTOR_EASE,
                      }}
                      className="group relative flex flex-col justify-between rounded-[8px] border border-[var(--color-border)] bg-[var(--color-surface)]/90 p-4 text-left transition-colors hover:border-[var(--color-border-strong)]"
                    >
                      <button
                        type="button"
                        onClick={() => onOpenProject(proj.projectId)}
                        className="flex flex-1 flex-col text-left"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <h3 className="line-clamp-1 font-display text-[15.5px] font-medium text-[var(--color-ink)]">
                            {displayTitle}
                          </h3>
                          <span className="font-mono-tabular shrink-0 text-[11px] text-[var(--color-ink-muted)] transition-opacity group-hover:opacity-0">
                            {formatRelativeDate(proj.updatedAt)}
                          </span>
                        </div>
                        <p className="mt-1.5 line-clamp-2 text-[12.5px] leading-relaxed text-[var(--color-ink-muted)]">
                          {proj.concept || '继续写作或生成剧本'}
                        </p>
                      </button>

                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void onDeleteProject(proj.projectId, displayTitle);
                        }}
                        className="absolute right-3 top-3.5 rounded-[4px] p-1 text-[var(--color-ink-muted)] opacity-0 transition-opacity hover:bg-[var(--color-danger-soft)] hover:text-[var(--color-danger)] group-hover:opacity-100 focus-visible:opacity-100"
                        title="删除作品"
                        aria-label={`删除 ${displayTitle}`}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </motion.div>
                  );
                })}
              </div>
            </>
          ) : (
            <div className="flex justify-center">
              <button
                type="button"
                onClick={onImportArchive}
                className="inline-flex items-center gap-1.5 text-[12.5px] text-[var(--color-ink-muted)] transition-colors hover:text-[var(--color-ink)]"
              >
                <Upload className="h-3.5 w-3.5" />
                导入已有工程归档
              </button>
            </div>
          )}
        </section>
      </div>
    </motion.main>
  );
}
