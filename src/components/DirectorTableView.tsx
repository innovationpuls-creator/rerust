import { useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  Check,
  ChevronDown,
  ChevronUp,
  Clapperboard,
  Film,
  Layers,
  MapPin,
  Package,
  Plus,
  Send,
  ShieldCheck,
  Sparkles,
  Square,
  User,
} from 'lucide-react';
import {
  DIRECTOR_EASE,
  FilmSprocketPulse,
  RACK_FOCUS_VARIANTS,
  SHOT_LIST_VARIANTS,
  TABLE_LEFT_VARIANTS,
  TABLE_RIGHT_VARIANTS,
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
  saveStatus: 'idle' | 'saving' | 'saved';
  assetBible: AssetBibleState;
  shots: ShotCardData[];
  mediaGenerations: MediaGenerationRecord[];
  freshMediaIds: Set<string>;
  generatingImageUnits: Set<number>;
  generatingVideoUnits: Set<number>;
  reviewResult: MediaReviewResult | null;
  onExtractAssets: () => void;
  isExtractingAssets: boolean;
  onGenerateShotsForScene: (scene: ParsedScene) => void;
  onGenerateAllShots: () => void;
  isGeneratingShots: boolean;
  onRunQualityCheck: () => void;
  onOpenVisualBible: (category?: AssetCategory, highlightId?: string) => void;
  onGenerateShotImage: (shot: ShotCardData) => void;
  onGenerateShotVideo: (shot: ShotCardData) => void;
  onUpdateShotCopy: (unitIndex: number, nextCopy: string) => void;
  onRewriteShot: (shot: ShotCardData) => void;
  onPreviewMedia: (record: MediaGenerationRecord) => void;
  onCopyPrompt: (text: string) => void;
  hasImageConfig: boolean;
  hasVideoConfig: boolean;
  onOpenEngineConfig: () => void;
  // Inline Pi Director composer
  composerStreaming: boolean;
  composerThinking: string;
  composerPreviewText: string;
  composerLabel: string;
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
  reviewResult,
  onExtractAssets,
  isExtractingAssets,
  onGenerateShotsForScene,
  onGenerateAllShots,
  isGeneratingShots,
  onRunQualityCheck,
  onOpenVisualBible,
  onGenerateShotImage,
  onGenerateShotVideo,
  onUpdateShotCopy,
  onRewriteShot,
  onPreviewMedia,
  onCopyPrompt,
  hasImageConfig,
  hasVideoConfig,
  onOpenEngineConfig,
  composerStreaming,
  composerThinking,
  composerPreviewText,
  composerLabel,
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

  const { matchedCharacters, matchedScenes, matchedProps, matchedIds } = useMemo(
    () => matchAssetsToScene(activeScene || null, assetBible),
    [activeScene, assetBible]
  );

  const totalAssetCount =
    assetBible.characters.length + assetBible.scenes.length + assetBible.props.length;

  const sceneMatchedShots = useMemo(
    () => matchShotsToScene(activeScene || null, scenes.length, shots),
    [activeScene, scenes.length, shots]
  );

  const visibleShots = shotScope === 'all' ? shots : sceneMatchedShots;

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

  const submitCommand = (preset?: string) => {
    const text = (preset ?? instruction).trim();
    if (!text || !activeScene) return;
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

    // If nothing matched in current scene text yet, surface a few global assets quietly
    if (chips.length === 0) {
      assetBible.characters
        .slice(0, 3)
        .forEach((c) => chips.push({ id: c.id, name: c.name, category: 'characters', matched: false }));
      assetBible.scenes
        .slice(0, 2)
        .forEach((s) => chips.push({ id: s.id, name: s.name, category: 'scenes', matched: false }));
      assetBible.props
        .slice(0, 2)
        .forEach((p) => chips.push({ id: p.id, name: p.name, category: 'props', matched: false }));
    }

    return chips;
  }, [assetBible, matchedCharacters, matchedProps, matchedScenes]);

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden lg:flex-row">
      {/* ── LEFT PANE: Scene-Anchored Manuscript Desk (~47%) ── */}
      <motion.section
        variants={TABLE_LEFT_VARIANTS}
        initial="initial"
        animate="animate"
        className="paper-grain relative flex min-h-0 w-full flex-col border-b border-[var(--color-border)] bg-[var(--color-paper)] lg:w-[47%] lg:border-b-0 lg:border-r"
      >
        {/* Whisper-quiet Scene Strip */}
        <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-[var(--color-border)] px-4">
          <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto py-1">
            {scenes.map((scene, idx) => {
              const active = idx === safeIndex;
              return (
                <button
                  key={scene.id}
                  type="button"
                  onClick={() => onSelectScene(idx)}
                  className={`relative shrink-0 rounded-[5px] px-2.5 py-1 text-[12px] transition-colors ${
                    active
                      ? 'font-medium text-[var(--color-accent)]'
                      : 'text-[var(--color-ink-muted)] hover:text-[var(--color-ink)]'
                  }`}
                >
                  {active && (
                    <motion.span
                      layoutId="scene-focus-bar"
                      transition={{ type: 'spring', stiffness: 420, damping: 34 }}
                      className="absolute inset-x-1.5 -bottom-[6px] h-[2px] rounded-full bg-[var(--color-accent)]"
                    />
                  )}
                  <span>{scene.label}</span>
                </button>
              );
            })}
            <button
              type="button"
              onClick={onAddScene}
              className="ml-1 inline-flex shrink-0 items-center gap-0.5 rounded-[5px] px-2 py-1 text-[11.5px] text-[var(--color-ink-muted)] transition-colors hover:bg-[var(--color-paper-muted)] hover:text-[var(--color-ink)]"
              title="追加新场次"
            >
              <Plus className="h-3 w-3" />
              新场次
            </button>
          </div>

          <div className="flex shrink-0 items-center gap-2 text-[11px] text-[var(--color-ink-muted)]">
            {activeScene?.estimatedSec ? (
              <span className="font-mono-tabular">
                约 {formatDurationLabel(activeScene.estimatedSec)}
              </span>
            ) : null}
            <span className="inline-flex items-center gap-1">
              {saveStatus === 'saving' ? (
                '保存中…'
              ) : saveStatus === 'saved' ? (
                <>
                  <Check className="h-3 w-3 text-[var(--color-ok)]" />
                  已保存
                </>
              ) : null}
            </span>
          </div>
        </div>

        {/* Manuscript Sheet with Rack-Focus Transition */}
        <div className="flex-1 overflow-y-auto px-6 pb-28 pt-7 sm:px-9">
          <AnimatePresence mode="wait">
            {activeScene && (
              <motion.div
                key={activeScene.id}
                variants={RACK_FOCUS_VARIANTS}
                initial="initial"
                animate="animate"
                exit="exit"
                className="mx-auto max-w-[600px]"
              >
                {/* Editable Scene Heading */}
                <input
                  type="text"
                  value={activeScene.heading}
                  onChange={(e) =>
                    onChangeSceneContent(safeIndex, e.target.value, activeScene.body)
                  }
                  placeholder="第一场 · 地点 · 夜 · 内"
                  aria-label="场次标题"
                  className="w-full border-b border-transparent bg-transparent pb-2 font-display text-[22px] font-semibold tracking-tight text-[var(--color-ink)] transition-colors placeholder:text-[var(--color-ink-muted)]/40 focus:border-[var(--color-border-strong)] focus:outline-none"
                />

                {/* Subtle scene meta line */}
                <div className="mt-1.5 flex items-center gap-3 text-[11.5px] text-[var(--color-ink-muted)]">
                  <span>{activeScene.location}</span>
                  {activeScene.timeOfDay && <span>{activeScene.timeOfDay}</span>}
                  {activeScene.intExt && <span>{activeScene.intExt}景</span>}
                  {matchedIds.size > 0 && (
                    <span className="text-[var(--color-accent)]">
                      本场关联 {matchedIds.size} 项资产
                    </span>
                  )}
                </div>

                {/* Manuscript body */}
                <textarea
                  value={activeScene.body}
                  onChange={(e) =>
                    onChangeSceneContent(safeIndex, activeScene.heading, e.target.value)
                  }
                  placeholder="写下动作、镜头与对白……&#10;&#10;例如：&#10;站台尽头的日光灯微微闪烁。陈叔戴着老花镜，指尖拂过铁皮饭盒盖上的划痕。&#10;&#10;林栖（气喘吁吁）&#10;请问，刚有没有人交过来一只蓝色双肩包？"
                  rows={18}
                  aria-label="场次正文"
                  className="script-body mt-5 min-h-[420px] w-full resize-none bg-transparent text-[15.5px] leading-[1.95] text-[var(--color-ink)] placeholder:text-[var(--color-ink-muted)]/38 focus:outline-none"
                />
              </motion.div>
            )}
          </AnimatePresence>
        </div>

        {/* Floating Inline Director Command Bar + Streaming Thinking Pill */}
        <div className="pointer-events-none absolute inset-x-0 bottom-0 px-5 pb-4 pt-8"
          style={{
            background:
              'linear-gradient(to top, var(--color-paper) 58%, transparent 100%)',
          }}
        >
          <div className="pointer-events-auto mx-auto max-w-[600px]">
            <AnimatePresence>
              {(composerStreaming || composerPreviewText) && (
                <motion.div
                  initial={{ opacity: 0, y: 10, scale: 0.985 }}
                  animate={{ opacity: 1, y: 0, scale: 1 }}
                  exit={{ opacity: 0, y: 8, scale: 0.985 }}
                  transition={{ duration: 0.24, ease: DIRECTOR_EASE }}
                  className="glass-panel mb-2 overflow-hidden rounded-[8px] border border-[var(--color-border-strong)] shadow-md"
                >
                  <div className="flex items-center justify-between gap-2 border-b border-[var(--color-border)] px-3.5 py-2">
                    <div className="flex items-center gap-2 text-[12px] text-[var(--color-ink)]">
                      {composerStreaming ? (
                        <FilmSprocketPulse />
                      ) : (
                        <Sparkles className="h-3.5 w-3.5 text-[var(--color-accent)]" />
                      )}
                      <span className="font-medium">{composerLabel || 'Pi 导演思考与落墨'}</span>
                    </div>
                    <div className="flex items-center gap-1.5">
                      {composerThinking && (
                        <button
                          type="button"
                          onClick={() => setShowThinking((v) => !v)}
                          className="inline-flex items-center gap-1 rounded-[4px] px-2 py-0.5 text-[11px] text-[var(--color-ink-muted)] hover:bg-[var(--color-paper-muted)] hover:text-[var(--color-ink)]"
                        >
                          思考链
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
                          中止
                        </button>
                      )}
                    </div>
                  </div>
                  {showThinking && composerThinking && (
                    <div className="max-h-28 overflow-y-auto border-b border-[var(--color-border)] bg-[var(--color-paper-muted)]/60 px-3.5 py-2 font-mono-tabular text-[11px] leading-relaxed text-[var(--color-ink-muted)] whitespace-pre-wrap">
                      {composerThinking}
                    </div>
                  )}
                  {composerPreviewText && (
                    <div className="max-h-36 overflow-y-auto px-3.5 py-2.5 font-display text-[13.5px] leading-relaxed text-[var(--color-ink)] whitespace-pre-wrap">
                      {composerPreviewText}
                      {composerStreaming && <span className="streaming-cursor" />}
                    </div>
                  )}
                </motion.div>
              )}
            </AnimatePresence>

            <div className="glass-panel rounded-[10px] border border-[var(--color-border-strong)] p-1.5 shadow-[0_6px_24px_rgba(28,25,23,0.08)]">
              <div className="flex items-center gap-2 pl-2.5 pr-1">
                <Sparkles className="h-3.5 w-3.5 shrink-0 text-[var(--color-accent)]" />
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
                  placeholder="告诉 Pi 导演怎么改这一场，或继续往下写…"
                  className="h-8 min-w-0 flex-1 bg-transparent text-[13px] text-[var(--color-ink)] placeholder:text-[var(--color-ink-muted)]/65 focus:outline-none"
                />
                <button
                  type="button"
                  onClick={() => submitCommand()}
                  disabled={composerStreaming || !instruction.trim()}
                  className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[6px] bg-[var(--color-accent)] text-white transition-colors hover:bg-[var(--color-accent-hover)] disabled:opacity-35"
                  title="发送给 Pi 导演"
                >
                  <Send className="h-3.5 w-3.5" />
                </button>
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-1 border-t border-[var(--color-border)]/70 px-1.5 pt-1.5">
                {[
                  { label: '续写本场', prompt: '延续当前场次的戏剧张力与人物声音，续写下一段动作与对白。' },
                  { label: '润色对白', prompt: '保留剧情不变，压缩冗余解释，让本场对白更克制、有潜台词和电影感。' },
                  { label: '新增反转', prompt: '在本场末尾加入一个克制而有力的小反转，引出下一场悬念。' },
                ].map((q) => (
                  <button
                    key={q.label}
                    type="button"
                    disabled={composerStreaming}
                    onClick={() => submitCommand(q.prompt)}
                    className="rounded-[4px] px-2 py-0.5 text-[11.5px] text-[var(--color-ink-muted)] transition-colors hover:bg-[var(--color-paper-muted)] hover:text-[var(--color-ink)] disabled:opacity-40"
                  >
                    {q.label}
                  </button>
                ))}
                <button
                  type="button"
                  disabled={isGeneratingShots || !activeScene}
                  onClick={() => activeScene && onGenerateShotsForScene(activeScene)}
                  className="ml-auto rounded-[4px] px-2 py-0.5 text-[11.5px] font-medium text-[var(--color-accent)] transition-colors hover:bg-[var(--color-accent-soft)] disabled:opacity-40"
                >
                  为本场拆镜
                </button>
              </div>
            </div>
          </div>
        </div>
      </motion.section>

      {/* ── RIGHT PANE: Scene-Linked Asset Chips & Storyboard Cards (~53%) ── */}
      <motion.section
        variants={TABLE_RIGHT_VARIANTS}
        initial="initial"
        animate="animate"
        className="flex min-h-0 w-full flex-1 flex-col overflow-hidden bg-[var(--color-paper-muted)]/35"
      >
        {/* Top Asset Chips Bar — Automatically Highlights Matched Scene Assets */}
        <div className="shrink-0 border-b border-[var(--color-border)] bg-[var(--color-paper)]/70 px-5 py-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
              <span className="mr-1 text-[11.5px] text-[var(--color-ink-muted)]">
                {matchedIds.size > 0 ? '本场登场' : '视觉资产'}
              </span>
              {quickAssetChips.length === 0 ? (
                <button
                  type="button"
                  onClick={onExtractAssets}
                  disabled={isExtractingAssets}
                  className="inline-flex items-center gap-1 rounded-full border border-dashed border-[var(--color-border-strong)] px-2.5 py-0.5 text-[11.5px] text-[var(--color-ink-muted)] transition-colors hover:border-[var(--color-accent)] hover:text-[var(--color-accent)]"
                >
                  <Sparkles className="h-3 w-3" />
                  {isExtractingAssets ? '提取中…' : '自动提取角色 / 场景 / 道具'}
                </button>
              ) : (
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
                      className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11.5px] transition-colors ${
                        chip.matched
                          ? 'asset-matched-glow border-[var(--color-accent)]/45 bg-[var(--color-accent-soft)] font-medium text-[var(--color-accent)]'
                          : 'border-[var(--color-border)] bg-[var(--color-surface)] text-[var(--color-ink-muted)] hover:text-[var(--color-ink)]'
                      }`}
                    >
                      <Icon className="h-3 w-3 opacity-80" />
                      <span>{chip.name}</span>
                    </button>
                  );
                })
              )}
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              {totalAssetCount > 0 && (
                <button
                  type="button"
                  onClick={onExtractAssets}
                  disabled={isExtractingAssets}
                  className="inline-flex items-center gap-1 rounded-[5px] px-2 py-1 text-[11.5px] text-[var(--color-ink-muted)] transition-colors hover:bg-[var(--color-paper-muted)] hover:text-[var(--color-ink)] disabled:opacity-40"
                >
                  <Sparkles className="h-3 w-3" />
                  {isExtractingAssets ? '提取中' : '重提'}
                </button>
              )}
              <button
                type="button"
                onClick={() => onOpenVisualBible('characters')}
                className="inline-flex items-center gap-1 rounded-[5px] border border-[var(--color-border)] bg-[var(--color-surface)] px-2.5 py-1 text-[11.5px] text-[var(--color-ink)] transition-colors hover:border-[var(--color-border-strong)]"
              >
                <Layers className="h-3 w-3 text-[var(--color-ink-muted)]" />
                圣经 {totalAssetCount}
              </button>
            </div>
          </div>
        </div>

        {/* Shot Stream Sub-bar */}
        <div className="flex shrink-0 items-center justify-between gap-2 px-5 pb-2 pt-3.5">
          <div className="flex items-center gap-1 rounded-[6px] bg-[var(--color-paper-muted)] p-0.5">
            {(
              [
                { id: 'scene', label: `本场镜头 ${sceneMatchedShots.length}` },
                { id: 'all', label: `全部 ${shots.length}` },
              ] as const
            ).map((opt) => {
              const active = shotScope === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setShotScope(opt.id)}
                  className={`rounded-[4px] px-2.5 py-1 text-[11.5px] transition-colors ${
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

          <div className="flex items-center gap-1.5">
            {reviewResult && (
              <span
                className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 font-mono-tabular text-[11px] font-medium ${
                  reviewResult.score >= 80
                    ? 'bg-[var(--color-ok-soft)] text-[var(--color-ok)]'
                    : 'bg-[var(--color-warn-soft)] text-[var(--color-warn)]'
                }`}
              >
                <ShieldCheck className="h-3 w-3" />
                {reviewResult.score} 分
              </span>
            )}
            {shots.length > 0 && (
              <button
                type="button"
                onClick={onRunQualityCheck}
                className="inline-flex h-7 items-center gap-1 rounded-[5px] px-2.5 text-[11.5px] text-[var(--color-ink-muted)] transition-colors hover:bg-[var(--color-surface)] hover:text-[var(--color-ink)]"
              >
                <ShieldCheck className="h-3.5 w-3.5" />
                质检
              </button>
            )}
            <button
              type="button"
              onClick={() =>
                activeScene ? onGenerateShotsForScene(activeScene) : onGenerateAllShots()
              }
              disabled={isGeneratingShots}
              className="inline-flex h-7 items-center gap-1.5 rounded-[5px] bg-[var(--color-ink)] px-3 text-[11.5px] font-medium text-[var(--color-paper)] transition-opacity hover:opacity-90 disabled:opacity-45"
            >
              {isGeneratingShots ? (
                <FilmSprocketPulse />
              ) : (
                <Clapperboard className="h-3.5 w-3.5" />
              )}
              <span>{isGeneratingShots ? '拆镜中…' : 'AI 拆镜'}</span>
            </button>
          </div>
        </div>

        {/* Storyboard Shot Cards Scroll Area */}
        <div className="flex-1 overflow-y-auto px-5 pb-8 pt-2">
          {visibleShots.length === 0 ? (
            <motion.div
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.35, ease: DIRECTOR_EASE }}
              className="viewfinder-frame mx-auto mt-6 flex max-w-[460px] flex-col items-center justify-center rounded-[10px] border border-dashed border-[var(--color-border-strong)] bg-[var(--color-surface)]/55 px-8 py-14 text-center"
            >
              <Film className="h-7 w-7 text-[var(--color-ink-muted)]/45" />
              <h3 className="mt-4 font-display text-[17px] font-semibold text-[var(--color-ink)]">
                {activeScene?.label || '本场'}尚未拆解镜头
              </h3>
              <p className="mt-1.5 text-[12.5px] leading-relaxed text-[var(--color-ink-muted)]">
                根据左侧剧本自动规划景别、运镜、时长与 Seedance 提示词，并支持直接出图和生成动态镜头。
              </p>
              <div className="mt-5 flex flex-wrap items-center justify-center gap-2.5">
                <button
                  type="button"
                  disabled={isGeneratingShots || !activeScene}
                  onClick={() => activeScene && onGenerateShotsForScene(activeScene)}
                  className="inline-flex h-9 items-center gap-1.5 rounded-[6px] bg-[var(--color-accent)] px-4 text-[12.5px] font-medium text-white transition-colors hover:bg-[var(--color-accent-hover)] disabled:opacity-45"
                >
                  <Sparkles className="h-3.5 w-3.5" />
                  为本场生成分镜
                </button>
                {scenes.length > 1 && (
                  <button
                    type="button"
                    disabled={isGeneratingShots}
                    onClick={onGenerateAllShots}
                    className="inline-flex h-9 items-center gap-1.5 rounded-[6px] border border-[var(--color-border-strong)] bg-[var(--color-surface)] px-4 text-[12.5px] text-[var(--color-ink)] transition-colors hover:bg-[var(--color-paper-muted)] disabled:opacity-45"
                  >
                    全片一键拆镜
                  </button>
                )}
              </div>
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
    </div>
  );
}
