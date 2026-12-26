import { useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  AlertCircle,
  ArrowRight,
  Check,
  ChevronDown,
  ChevronUp,
  Film,
  MapPin,
  Package,
  Plus,
  RefreshCw,
  Send,
  Sparkles,
  Square,
  User,
  Users,
  X,
} from 'lucide-react';
import {
  DIRECTOR_EASE,
  FilmSprocketPulse,
  RACK_FOCUS_VARIANTS,
  SHOT_LIST_VARIANTS,
} from '../lib/motion';
import {
  formatDurationLabel,
  matchAssetsToScene,
  matchShotsToScene,
} from '../lib/scenes';
import type {
  AssetBibleState,
  AssetCategory,
  MediaGenerationRecord,
  MediaReviewResult,
  ParsedScene,
  ShotCardData,
} from '../types/cineforge';
import { ShotCard } from './ShotCard';

export interface DirectorTableViewProps {
  scenes: ParsedScene[];
  activeSceneIndex: number;
  onSelectScene: (index: number) => void;
  onAddScene: () => void;
  onChangeSceneContent: (sceneIndex: number, nextHeading: string, nextBody: string) => void;
  saveStatus: 'idle' | 'saving' | 'saved' | 'failed';
  assetBible: AssetBibleState;
  shots: ShotCardData[];
  mediaGenerations: MediaGenerationRecord[];
  freshMediaIds: Set<string>;
  generatingImageUnits: Set<number>;
  generatingVideoUnits: Set<number>;
  reviewResult: MediaReviewResult | null;
  onBuildVisuals: () => void;
  onExtractAssets: () => void;
  isExtractingAssets: boolean;
  onGenerateShotsForScene: (scene: ParsedScene) => void;
  onGenerateAllShots: () => void;
  isGeneratingShots: boolean;
  onRunQualityCheck: () => void;
  onOpenVisualBible: (category?: AssetCategory, highlightId?: string) => void;
  onGenerateShotImage: (shot: ShotCardData) => void;
  onGenerateShotVideo: (shot: ShotCardData, firstFrame: string | null) => void;
  onCancelShotMedia: (shot: ShotCardData, kind: 'image' | 'video') => void;
  onUpdateShotCopy: (unitIndex: number, nextCopy: string) => void;
  onRewriteShot: (shot: ShotCardData) => void;
  onPreviewMedia: (record: MediaGenerationRecord) => void;
  onCopyPrompt: (text: string) => void;
  hasImageConfig: boolean;
  hasVideoConfig: boolean;
  onOpenEngineConfig: () => void;
  // Inline AI composer
  isGeneratingScript?: boolean;
  composerStreaming: boolean;
  composerThinking: string;
  composerPreviewText: string;
  composerLabel: string;
  composerError?: string | null;
  onDismissComposerError?: () => void;
  onRetryGenerate?: () => void;
  onRunDirectorCommand: (instruction: string, scene: ParsedScene) => void;
  onAbortComposer: () => void;
  providerConnected: boolean;
  onOpenPiModal: () => void;
}

export function DirectorTableView({
  scenes,
  activeSceneIndex,
  onSelectScene,
  onAddScene,
  onChangeSceneContent,
  saveStatus,
  assetBible,
  shots,
  mediaGenerations,
  freshMediaIds,
  generatingImageUnits,
  generatingVideoUnits,
  onBuildVisuals,
  isExtractingAssets,
  onGenerateShotsForScene,
  onGenerateAllShots,
  isGeneratingShots,
  onOpenVisualBible,
  onGenerateShotImage,
  onGenerateShotVideo,
  onCancelShotMedia,
  onUpdateShotCopy,
  onRewriteShot,
  onPreviewMedia,
  onCopyPrompt,
  hasImageConfig,
  hasVideoConfig,
  onOpenEngineConfig,
  isGeneratingScript = false,
  composerStreaming,
  composerThinking,
  composerPreviewText,
  composerLabel,
  composerError = null,
  onDismissComposerError,
  onRetryGenerate,
  onRunDirectorCommand,
  onAbortComposer,
  providerConnected,
  onOpenPiModal,
}: DirectorTableViewProps) {
  const [shotScope, setShotScope] = useState<'scene' | 'all'>('scene');
  const [instruction, setInstruction] = useState('');
  const [showThinking, setShowThinking] = useState(false);
  const [assetPulseKey, setAssetPulseKey] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  const safeIndex = Math.min(Math.max(0, activeSceneIndex), Math.max(0, scenes.length - 1));
  const activeScene = scenes[safeIndex] || scenes[0];

  useEffect(() => {
    setAssetPulseKey((k) => k + 1);
  }, [safeIndex]);

  const { matchedCharacters, matchedScenes, matchedProps } = useMemo(
    () => matchAssetsToScene(activeScene || null, assetBible),
    [activeScene, assetBible]
  );

  const totalAssetCount =
    assetBible.characters.length + assetBible.scenes.length + assetBible.props.length;

  const isBuildingVisuals = isExtractingAssets || isGeneratingShots;
  const hasVisualWork = shots.length > 0 || totalAssetCount > 0 || isBuildingVisuals;
  const showSceneStrip = scenes.length > 1;
  const showScopeToggle = scenes.length > 1 && shots.length > 0;

  const sceneMatchedShots = useMemo(
    () => matchShotsToScene(activeScene || null, scenes.length, shots),
    [activeScene, scenes.length, shots]
  );

  const visibleShots =
    showScopeToggle && shotScope === 'scene' ? sceneMatchedShots : shots;

  const mediaByUnit = useMemo(() => {
    const map = new Map<number, MediaGenerationRecord[]>();
    for (const rec of mediaGenerations) {
      if (typeof rec.unitIndex !== 'number') continue;
      const list = map.get(rec.unitIndex) || [];
      list.push(rec);
      map.set(rec.unitIndex, list);
    }
    return map;
  }, [mediaGenerations]);

  const isEditorLocked = isGeneratingScript || composerStreaming;
  const showComposerPreviewText = Boolean(composerPreviewText) && !isGeneratingScript;

  const submitCommand = (preset?: string) => {
    const text = (preset ?? instruction).trim();
    if (!text || !activeScene || isEditorLocked) return;
    if (!providerConnected) {
      onOpenPiModal();
      return;
    }
    setInstruction('');
    onRunDirectorCommand(text, activeScene);
  };

  const quickAssetChips = useMemo(() => {
    const chips: Array<{
      id: string;
      name: string;
      category: AssetCategory;
      matched: boolean;
    }> = [];

    matchedCharacters.forEach((c) =>
      chips.push({ id: c.id, name: c.name, category: 'characters', matched: true })
    );
    matchedScenes.forEach((s) =>
      chips.push({ id: s.id, name: s.name, category: 'scenes', matched: true })
    );
    matchedProps.forEach((p) =>
      chips.push({ id: p.id, name: p.name, category: 'props', matched: true })
    );

    if (chips.length === 0) {
      assetBible.characters
        .slice(0, 3)
        .forEach((c) =>
          chips.push({ id: c.id, name: c.name, category: 'characters', matched: false })
        );
      assetBible.scenes
        .slice(0, 2)
        .forEach((s) =>
          chips.push({ id: s.id, name: s.name, category: 'scenes', matched: false })
        );
      assetBible.props
        .slice(0, 2)
        .forEach((p) =>
          chips.push({ id: p.id, name: p.name, category: 'props', matched: false })
        );
    }

    return chips;
  }, [assetBible, matchedCharacters, matchedProps, matchedScenes]);

  const handleRegenerateVisuals = () => {
    if (totalAssetCount === 0) {
      onBuildVisuals();
      return;
    }
    if (activeScene && scenes.length > 1) {
      onGenerateShotsForScene(activeScene);
      return;
    }
    if (activeScene) {
      onGenerateShotsForScene(activeScene);
    } else {
      onGenerateAllShots();
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden lg:flex-row">
      {/* ── SCRIPT PANE: Centered Archival Paper (Mode A) → Left 46% (Mode B) ── */}
      <motion.section
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        transition={{ duration: 0.3, ease: DIRECTOR_EASE }}
        className={`paper-grain relative flex min-h-0 flex-col bg-[var(--color-paper)] transition-[width] duration-300 ease-out ${
          hasVisualWork
            ? 'w-full border-b border-[var(--color-border)] lg:w-[46%] lg:shrink-0 lg:border-b-0 lg:border-r'
            : 'w-full flex-1'
        }`}
      >
        {/* Scene Strip — Hidden completely for single-scene scripts */}
        {showSceneStrip ? (
          <div className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-[var(--color-border)] px-5">
            <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto py-1">
              {scenes.map((scene, idx) => {
                const active = idx === safeIndex;
                return (
                  <button
                    key={scene.id}
                    type="button"
                    onClick={() => onSelectScene(idx)}
                    className={`relative shrink-0 rounded-[5px] px-2.5 py-1 text-[12.5px] transition-colors ${
                      active
                        ? 'font-medium text-[var(--color-accent)]'
                        : 'text-[var(--color-ink-muted)] hover:text-[var(--color-ink)]'
                    }`}
                  >
                    {active && (
                      <motion.span
                        layoutId="scene-focus-bar"
                        transition={{ type: 'spring', stiffness: 420, damping: 34 }}
                        className="absolute inset-x-1.5 -bottom-[8px] h-[2px] rounded-full bg-[var(--color-accent)]"
                      />
                    )}
                    <span>{scene.label}</span>
                  </button>
                );
              })}
              <button
                type="button"
                onClick={onAddScene}
                className="ml-1 inline-flex shrink-0 items-center gap-0.5 rounded-[5px] px-2 py-1 text-[12px] text-[var(--color-ink-muted)] transition-colors hover:bg-[var(--color-paper-muted)] hover:text-[var(--color-ink)]"
                title="新增场次"
              >
                <Plus className="h-3.5 w-3.5" />
                新场次
              </button>
            </div>

            <div className="flex shrink-0 items-center gap-2.5 text-[11.5px] text-[var(--color-ink-muted)]">
              {activeScene?.estimatedSec ? (
                <span className="font-mono-tabular">
                  约 {formatDurationLabel(activeScene.estimatedSec)}
                </span>
              ) : null}
              <span className="inline-flex items-center gap-1">
                {isGeneratingScript ? (
                  '起草中…'
                ) : saveStatus === 'saving' ? (
                  '保存中…'
                ) : saveStatus === 'failed' ? (
                  <span className="text-[var(--color-danger)]">未保存</span>
                ) : saveStatus === 'saved' ? (
                  <>
                    <Check className="h-3 w-3 text-[var(--color-ok)]" />
                    已保存
                  </>
                ) : null}
              </span>
            </div>
          </div>
        ) : (
          (isGeneratingScript || saveStatus !== 'idle') && (
            <div className="pointer-events-none absolute right-6 top-5 z-10 inline-flex items-center gap-1 text-[11.5px] text-[var(--color-ink-muted)]">
              {isGeneratingScript ? (
                '起草中…'
              ) : saveStatus === 'saving' ? (
                '保存中…'
              ) : saveStatus === 'failed' ? (
                <span className="text-[var(--color-danger)]">未保存</span>
              ) : (
                <>
                  <Check className="h-3 w-3 text-[var(--color-ok)]" />
                  已保存
                </>
              )}
            </div>
          )
        )}

        {/* Warm Archival Manuscript Sheet */}
        <div
          className={`flex-1 overflow-y-auto ${
            hasVisualWork
              ? 'px-6 pb-28 pt-8 sm:px-9'
              : 'px-6 pb-32 pt-10 sm:px-12 sm:pt-14'
          }`}
        >
          <AnimatePresence mode="wait">
            {activeScene && (
              <motion.div
                key={activeScene.id}
                variants={RACK_FOCUS_VARIANTS}
                initial="initial"
                animate="animate"
                exit="exit"
                className={`mx-auto w-full ${
                  hasVisualWork ? 'max-w-[600px]' : 'max-w-[720px]'
                }`}
              >
                {/* Editable Scene Heading — clean, borderless, no redundant meta line */}
                <input
                  type="text"
                  value={activeScene.heading}
                  readOnly={isEditorLocked}
                  onChange={(e) => {
                    if (isEditorLocked) return;
                    onChangeSceneContent(safeIndex, e.target.value, activeScene.body);
                  }}
                  placeholder={isGeneratingScript ? '正在起草剧本…' : '第一场 · 写一个场景标题'}
                  aria-label="场次标题"
                  className={`w-full border-0 bg-transparent pb-2 font-display font-semibold tracking-tight text-[var(--color-ink)] transition-colors placeholder:text-[var(--color-ink-muted)]/40 focus:outline-none ${
                    hasVisualWork ? 'text-[22px]' : 'text-[26px]'
                  }`}
                />

                {/* Borderless Serif Manuscript Body */}
                <textarea
                  value={activeScene.body}
                  readOnly={isEditorLocked}
                  onChange={(e) => {
                    if (isEditorLocked) return;
                    onChangeSceneContent(safeIndex, activeScene.heading, e.target.value);
                  }}
                  placeholder={
                    isGeneratingScript
                      ? 'AI 正在落笔撰写画面、动作与对白……'
                      : '在这里写下画面、动作与对白……\n\n例如：\n站台尽头的日光灯微微闪烁。陈叔戴着老花镜，指尖拂过铁皮饭盒盖上的划痕。\n\n林栖（轻声喘气）\n请问，刚才有没有人交过来一只蓝色双肩包？'
                  }
                  rows={18}
                  aria-label="场次正文"
                  className="script-body mt-5 min-h-[440px] w-full resize-none border-0 bg-transparent text-[16px] leading-[1.95] text-[var(--color-ink)] placeholder:text-[var(--color-ink-muted)]/38 focus:outline-none"
                />
              </motion.div>
            )}
          </AnimatePresence>
        </div>

        {/* Quiet Floating Bottom Bar + Streaming Preview Pill */}
        <div
          className="pointer-events-none absolute inset-x-0 bottom-0 px-5 pb-5 pt-10"
          style={{
            background:
              'linear-gradient(to top, var(--color-paper) 62%, transparent 100%)',
          }}
        >
          <div
            className={`pointer-events-auto mx-auto w-full ${
              hasVisualWork ? 'max-w-[600px]' : 'max-w-[720px]'
            }`}
          >
            <AnimatePresence>
              {composerError && !composerStreaming && (
                <motion.div
                  key="composer-error-banner"
                  role="alert"
                  initial={{ opacity: 0, y: 10, scale: 0.985 }}
                  animate={{ opacity: 1, y: 0, scale: 1 }}
                  exit={{ opacity: 0, y: 8, scale: 0.985 }}
                  transition={{ duration: 0.2, ease: DIRECTOR_EASE }}
                  className="mb-2.5 flex items-start justify-between gap-3 rounded-[8px] border border-[var(--color-danger)]/35 bg-[var(--color-danger-soft)] px-3.5 py-2.5 text-[12.5px] text-[var(--color-danger)] shadow-sm"
                >
                  <div className="flex min-w-0 items-start gap-2">
                    <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                    <span className="break-words leading-relaxed">{composerError}</span>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {onRetryGenerate && (
                      <button
                        type="button"
                        onClick={onRetryGenerate}
                        className="inline-flex h-6 items-center gap-1 rounded-[4px] border border-[var(--color-danger)]/40 bg-[var(--color-surface)] px-2 text-[11.5px] font-medium text-[var(--color-danger)] transition-colors hover:bg-[var(--color-paper)]"
                      >
                        <RefreshCw className="h-3 w-3" />
                        重试
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={onOpenPiModal}
                      className="inline-flex h-6 items-center rounded-[4px] border border-[var(--color-danger)]/30 bg-transparent px-2 text-[11.5px] font-medium text-[var(--color-danger)] transition-colors hover:bg-black/5"
                    >
                      模型设置
                    </button>
                    {onDismissComposerError && (
                      <button
                        type="button"
                        onClick={onDismissComposerError}
                        aria-label="关闭错误提示"
                        className="inline-flex h-6 w-6 items-center justify-center rounded-[4px] text-[var(--color-danger)]/80 hover:bg-black/5 hover:text-[var(--color-danger)]"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>
                </motion.div>
              )}

              {(composerStreaming || showComposerPreviewText) && (
                <motion.div
                  key="composer-streaming-pill"
                  initial={{ opacity: 0, y: 10, scale: 0.985 }}
                  animate={{ opacity: 1, y: 0, scale: 1 }}
                  exit={{ opacity: 0, y: 8, scale: 0.985 }}
                  transition={{ duration: 0.24, ease: DIRECTOR_EASE }}
                  className="glass-panel mb-2.5 overflow-hidden rounded-[8px] border border-[var(--color-border-strong)] shadow-md"
                >
                  <div className="flex items-center justify-between gap-2 border-b border-[var(--color-border)] px-3.5 py-2">
                    <div className="flex items-center gap-2 text-[12px] text-[var(--color-ink)]">
                      {composerStreaming ? (
                        <FilmSprocketPulse />
                      ) : (
                        <Sparkles className="h-3.5 w-3.5 text-[var(--color-accent)]" />
                      )}
                      <span className="font-medium">{composerLabel || 'AI 正在思考与落墨'}</span>
                    </div>
                    <div className="flex items-center gap-1.5">
                      {composerThinking && (
                        <button
                          type="button"
                          onClick={() => setShowThinking((v) => !v)}
                          className="inline-flex items-center gap-1 rounded-[4px] px-2 py-0.5 text-[11px] text-[var(--color-ink-muted)] hover:bg-[var(--color-paper-muted)] hover:text-[var(--color-ink)]"
                        >
                          思考过程
                          {showThinking ? (
                            <ChevronUp className="h-3 w-3" />
                          ) : (
                            <ChevronDown className="h-3 w-3" />
                          )}
                        </button>
                      )}
                      {composerStreaming && (
                        <button
                          type="button"
                          onClick={onAbortComposer}
                          className="inline-flex items-center gap-1 rounded-[4px] bg-[var(--color-danger-soft)] px-2 py-0.5 text-[11px] font-medium text-[var(--color-danger)] hover:opacity-90"
                        >
                          <Square className="h-2.5 w-2.5 fill-current" />
                          停止
                        </button>
                      )}
                    </div>
                  </div>
                  {showThinking && composerThinking && (
                    <div className="max-h-28 overflow-y-auto border-b border-[var(--color-border)] bg-[var(--color-paper-muted)]/60 px-3.5 py-2 font-mono-tabular text-[11px] leading-relaxed text-[var(--color-ink-muted)] whitespace-pre-wrap">
                      {composerThinking}
                    </div>
                  )}
                  {showComposerPreviewText && (
                    <div className="max-h-36 overflow-y-auto px-3.5 py-2.5 font-display text-[13.5px] leading-relaxed text-[var(--color-ink)] whitespace-pre-wrap">
                      {composerPreviewText}
                      {composerStreaming && <span className="streaming-cursor" />}
                    </div>
                  )}
                </motion.div>
              )}
            </AnimatePresence>

            <div className="flex flex-wrap items-center gap-2.5 sm:flex-nowrap">
              <div className="glass-panel flex min-w-0 flex-1 items-center gap-1.5 rounded-[10px] border border-[var(--color-border-strong)] px-2.5 py-1.5 shadow-[0_6px_22px_rgba(28,25,23,0.06)]">
                <input
                  ref={inputRef}
                  type="text"
                  value={instruction}
                  onChange={(e) => setInstruction(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault();
                      submitCommand();
                    }
                  }}
                  placeholder="告诉 AI 怎么改这一场…"
                  className="h-8 min-w-0 flex-1 border-0 bg-transparent px-1 text-[13px] text-[var(--color-ink)] placeholder:text-[var(--color-ink-muted)]/65 focus:outline-none"
                />
                <div className="flex shrink-0 items-center gap-1 border-l border-[var(--color-border)] pl-1.5">
                  <button
                    type="button"
                    disabled={composerStreaming}
                    onClick={() =>
                      submitCommand('延续当前场次的氛围与人物语气，自然续写下一段动作与对白。')
                    }
                    className="rounded-[5px] px-2 py-1 text-[12px] text-[var(--color-ink-muted)] transition-colors hover:bg-[var(--color-paper-muted)] hover:text-[var(--color-ink)] disabled:opacity-40"
                  >
                    续写
                  </button>
                  <button
                    type="button"
                    disabled={composerStreaming}
                    onClick={() =>
                      submitCommand('保留剧情不变，精简冗余描述，让本场对白更克制、更有画面感。')
                    }
                    className="rounded-[5px] px-2 py-1 text-[12px] text-[var(--color-ink-muted)] transition-colors hover:bg-[var(--color-paper-muted)] hover:text-[var(--color-ink)] disabled:opacity-40"
                  >
                    润色
                  </button>
                </div>
                <button
                  type="button"
                  onClick={() => submitCommand()}
                  disabled={composerStreaming || !instruction.trim()}
                  className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[6px] bg-[var(--color-ink)] text-[var(--color-paper)] transition-opacity hover:opacity-85 disabled:opacity-25"
                  title="发送修改指令"
                >
                  <Send className="h-3.5 w-3.5" />
                </button>
              </div>

              {/* Mode A ONLY: Single clear primary next-step button */}
              {!hasVisualWork && (
                <button
                  type="button"
                  onClick={onBuildVisuals}
                  disabled={isBuildingVisuals}
                  className="inline-flex h-[46px] shrink-0 items-center gap-2 rounded-[10px] bg-[var(--color-accent)] px-4 text-[13.5px] font-medium text-white shadow-[0_6px_20px_rgba(180,83,9,0.2)] transition-colors hover:bg-[var(--color-accent-hover)] disabled:opacity-45"
                >
                  <span>生成角色与分镜</span>
                  <ArrowRight className="h-4 w-4" />
                </button>
              )}
            </div>
          </div>
        </div>
      </motion.section>

      {/* ── RIGHT PANE: Unfolds smoothly when visual work exists or starts generating ── */}
      <AnimatePresence initial={false}>
        {hasVisualWork && (
          <motion.section
            key="visual-storyboard-pane"
            initial={{ opacity: 0, x: 24 }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, x: 24 }}
            transition={{ duration: 0.34, ease: DIRECTOR_EASE }}
            className="flex min-h-0 w-full flex-1 flex-col overflow-hidden bg-[var(--color-paper-muted)]/35"
          >
            {/* Single Calm Merged Header Row */}
            <div className="flex min-h-[48px] shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--color-border)] bg-[var(--color-paper)]/75 px-5 py-2">
              <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto">
                <span className="mr-1 shrink-0 text-[12px] font-medium text-[var(--color-ink-muted)]">
                  角色与场景
                </span>
                {quickAssetChips.length > 0 ? (
                  quickAssetChips.map((chip) => {
                    const Icon =
                      chip.category === 'characters'
                        ? User
                        : chip.category === 'scenes'
                          ? MapPin
                          : Package;
                    return (
                      <button
                        key={`${chip.id}-${assetPulseKey}`}
                        type="button"
                        onClick={() => onOpenVisualBible(chip.category, chip.id)}
                        className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11.5px] transition-colors ${
                          chip.matched
                            ? 'asset-matched-glow border-[var(--color-accent)]/40 bg-[var(--color-accent-soft)] font-medium text-[var(--color-accent)]'
                            : 'border-[var(--color-border)] bg-[var(--color-surface)] text-[var(--color-ink-muted)] hover:text-[var(--color-ink)]'
                        }`}
                      >
                        <Icon className="h-3 w-3 opacity-80" />
                        <span>{chip.name}</span>
                      </button>
                    );
                  })
                ) : isExtractingAssets ? (
                  <span className="inline-flex shrink-0 items-center gap-1.5 text-[11.5px] text-[var(--color-ink-muted)]">
                    <FilmSprocketPulse />
                    正在提取…
                  </span>
                ) : null}
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                {showScopeToggle && (
                  <div className="mr-1 flex items-center gap-0.5 rounded-[6px] bg-[var(--color-paper-muted)] p-0.5">
                    {(
                      [
                        { id: 'scene', label: '本场' },
                        { id: 'all', label: '全部' },
                      ] as const
                    ).map((opt) => {
                      const active = shotScope === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => setShotScope(opt.id)}
                          className={`rounded-[4px] px-2 py-0.5 text-[11.5px] transition-colors ${
                            active
                              ? 'bg-[var(--color-surface)] font-medium text-[var(--color-ink)] shadow-[0_1px_2px_rgba(28,25,23,0.06)]'
                              : 'text-[var(--color-ink-muted)] hover:text-[var(--color-ink)]'
                          }`}
                        >
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>
                )}

                <button
                  type="button"
                  onClick={() => onOpenVisualBible('characters')}
                  className="inline-flex h-7 items-center gap-1 rounded-[5px] px-2.5 text-[12px] text-[var(--color-ink-muted)] transition-colors hover:bg-[var(--color-paper-muted)] hover:text-[var(--color-ink)]"
                >
                  <Users className="h-3.5 w-3.5" />
                  <span>管理角色</span>
                </button>

                {isBuildingVisuals ? (
                  <span className="inline-flex h-7 items-center gap-1.5 rounded-[5px] bg-[var(--color-accent-soft)] px-2.5 text-[12px] text-[var(--color-accent)]">
                    <FilmSprocketPulse />
                    <span>生成中</span>
                  </span>
                ) : (
                  <button
                    type="button"
                    onClick={handleRegenerateVisuals}
                    className="inline-flex h-7 items-center gap-1 rounded-[5px] px-2.5 text-[12px] text-[var(--color-ink-muted)] transition-colors hover:bg-[var(--color-paper-muted)] hover:text-[var(--color-ink)]"
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                    <span>重新生成</span>
                  </button>
                )}
              </div>
            </div>

            {/* Storyboard Cards / Calm Progress State */}
            <div className="flex-1 overflow-y-auto px-5 pb-8 pt-4">
              {isBuildingVisuals && visibleShots.length === 0 ? (
                <motion.div
                  initial={{ opacity: 0, y: 8 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ duration: 0.3, ease: DIRECTOR_EASE }}
                  className="mx-auto mt-10 flex max-w-[420px] flex-col items-center justify-center rounded-[12px] border border-[var(--color-border)] bg-[var(--color-surface)]/80 px-8 py-14 text-center"
                >
                  <FilmSprocketPulse />
                  <h3 className="mt-4 font-display text-[17px] font-semibold text-[var(--color-ink)]">
                    {isExtractingAssets ? '正在梳理角色与场景…' : '正在生成分镜…'}
                  </h3>
                  <p className="mt-1.5 text-[12.5px] leading-relaxed text-[var(--color-ink-muted)]">
                    AI 正在阅读左侧剧本，完成后会自动展示在这里。
                  </p>
                </motion.div>
              ) : visibleShots.length === 0 ? (
                <motion.div
                  initial={{ opacity: 0, y: 8 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ duration: 0.3, ease: DIRECTOR_EASE }}
                  className="mx-auto mt-10 flex max-w-[420px] flex-col items-center justify-center rounded-[12px] border border-[var(--color-border)] bg-[var(--color-surface)]/75 px-8 py-14 text-center"
                >
                  <Film className="h-6 w-6 text-[var(--color-ink-muted)]/45" />
                  <h3 className="mt-3.5 font-display text-[17px] font-semibold text-[var(--color-ink)]">
                    {scenes.length > 1 && activeScene ? `${activeScene.label}尚未生成分镜` : '尚未生成分镜'}
                  </h3>
                  <p className="mt-1.5 text-[12.5px] leading-relaxed text-[var(--color-ink-muted)]">
                    根据左侧剧本规划景别、运镜、时长与画面提示词。
                  </p>
                  <button
                    type="button"
                    disabled={isBuildingVisuals}
                    onClick={() =>
                      activeScene ? onGenerateShotsForScene(activeScene) : onGenerateAllShots()
                    }
                    className="mt-5 inline-flex h-9 items-center gap-1.5 rounded-[7px] bg-[var(--color-accent)] px-4 text-[12.5px] font-medium text-white transition-colors hover:bg-[var(--color-accent-hover)] disabled:opacity-45"
                  >
                    <Sparkles className="h-3.5 w-3.5" />
                    <span>生成分镜</span>
                  </button>
                </motion.div>
              ) : (
                <motion.div
                  key={`shots-${safeIndex}-${shotScope}`}
                  variants={SHOT_LIST_VARIANTS}
                  initial="initial"
                  animate="animate"
                  className="grid grid-cols-1 gap-4 xl:grid-cols-2"
                >
                  {visibleShots.map((shot) => (
                    <ShotCard
                      key={`shot-${shot.unitIndex}`}
                      shot={shot}
                      mediaRecords={mediaByUnit.get(shot.unitIndex) || []}
                      freshMediaIds={freshMediaIds}
                      generatingImage={generatingImageUnits.has(shot.unitIndex)}
                      generatingVideo={generatingVideoUnits.has(shot.unitIndex)}
                      onGenerateImage={onGenerateShotImage}
                      onGenerateVideo={onGenerateShotVideo}
                      onCancelMedia={onCancelShotMedia}
                      onUpdateCopyArea={onUpdateShotCopy}
                      onRewriteShot={onRewriteShot}
                      onPreviewMedia={onPreviewMedia}
                      onCopyPrompt={onCopyPrompt}
                      hasImageConfig={hasImageConfig}
                      hasVideoConfig={hasVideoConfig}
                      onOpenEngineConfig={onOpenEngineConfig}
                    />
                  ))}
                </motion.div>
              )}
            </div>
          </motion.section>
        )}
      </AnimatePresence>
    </div>
  );
}
