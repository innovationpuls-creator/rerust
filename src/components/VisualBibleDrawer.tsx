import { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  Check,
  Copy,
  ImagePlus,
  MapPin,
  Package,
  Plus,
  Save,
  Sparkles,
  Trash2,
  User,
  X,
} from 'lucide-react';
import { EditorialButton, StatusPill } from './EditorialPrimitives';
import { DIRECTOR_EASE, DRAWER_VARIANTS, FilmSprocketPulse } from '../lib/motion';
import type { AssetBibleState, AssetCategory, AssetItem } from '../types/cineforge';

export interface VisualBibleDrawerProps {
  open: boolean;
  onClose: () => void;
  initialCategory?: AssetCategory;
  highlightAssetId?: string | null;
  bible: AssetBibleState;
  onSaveBible: (next: AssetBibleState) => Promise<void>;
  onExtractFromScript: () => Promise<void>;
  isExtracting: boolean;
  hasImageConfig: boolean;
  onGenerateReferenceImage: (item: AssetItem) => Promise<void>;
  onOpenEngineConfig: () => void;
  onToast: (message: string, tone?: 'ok' | 'warn' | 'error' | 'info') => void;
}

const CATEGORY_META: Array<{
  key: AssetCategory;
  label: string;
  icon: typeof User;
  subtitlePlaceholder: string;
  emptyText: string;
}> = [
  {
    key: 'characters',
    label: '角色',
    icon: User,
    subtitlePlaceholder: '角色定位 / 年龄气质',
    emptyText: '尚未收录角色档案，可点击「AI 重新提取」或手动新增角色。',
  },
  {
    key: 'scenes',
    label: '场景',
    icon: MapPin,
    subtitlePlaceholder: '时空类型（如：夜 · 内景）',
    emptyText: '尚未收录场景设定，可点击「AI 重新提取」或手动新增场景。',
  },
  {
    key: 'props',
    label: '道具',
    icon: Package,
    subtitlePlaceholder: '道具类别 / 归属关系',
    emptyText: '尚未收录关键道具，可点击「AI 重新提取」或手动新增道具。',
  },
];

function uid(): string {
  return `asset_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
}

function findCategoryForAsset(
  bible: AssetBibleState,
  assetId: string | null | undefined
): AssetCategory | null {
  if (!assetId) return null;
  if (bible.characters.some((c) => c.id === assetId)) return 'characters';
  if (bible.scenes.some((s) => s.id === assetId)) return 'scenes';
  if (bible.props.some((p) => p.id === assetId)) return 'props';
  return null;
}

function cloneBible(bible: AssetBibleState): AssetBibleState {
  return {
    characters: bible.characters.map((i) => ({ ...i })),
    scenes: bible.scenes.map((i) => ({ ...i })),
    props: bible.props.map((i) => ({ ...i })),
  };
}

export function VisualBibleDrawer({
  open,
  onClose,
  initialCategory = 'characters',
  highlightAssetId,
  bible,
  onSaveBible,
  onExtractFromScript,
  isExtracting,
  hasImageConfig,
  onGenerateReferenceImage,
  onOpenEngineConfig,
  onToast,
}: VisualBibleDrawerProps) {
  const [category, setCategory] = useState<AssetCategory>(initialCategory);
  const [draft, setDraft] = useState<AssetBibleState>(() => cloneBible(bible));
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [generatingId, setGeneratingId] = useState<string | null>(null);
  const [activeHighlightId, setActiveHighlightId] = useState<string | null>(null);

  const cardRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const wasOpenRef = useRef(false);
  const wasExtractingRef = useRef(false);

  // Sync draft when drawer opens or extraction finishes or clean external update arrives
  useEffect(() => {
    const justOpened = open && !wasOpenRef.current;
    const justFinishedExtract = wasExtractingRef.current && !isExtracting;
    wasOpenRef.current = open;
    wasExtractingRef.current = isExtracting;

    if (justOpened) {
      setDraft(cloneBible(bible));
      setDirty(false);
      const matchedCat = findCategoryForAsset(bible, highlightAssetId);
      setCategory(matchedCat ?? initialCategory);
      if (highlightAssetId) {
        setActiveHighlightId(highlightAssetId);
      } else {
        setActiveHighlightId(null);
      }
      return;
    }

    if (justFinishedExtract || (!dirty && open)) {
      setDraft(cloneBible(bible));
      if (justFinishedExtract) setDirty(false);
    }
  }, [open, bible, initialCategory, highlightAssetId, isExtracting, dirty]);

  // React to highlightAssetId changes while drawer is already open
  useEffect(() => {
    if (!open || !highlightAssetId) return;
    const matchedCat = findCategoryForAsset(draft, highlightAssetId);
    if (matchedCat) {
      setCategory(matchedCat);
    }
    setActiveHighlightId(highlightAssetId);
  }, [open, highlightAssetId]); // eslint-disable-line react-hooks/exhaustive-deps

  // Scroll highlighted card into view and fade highlight ring after 2.4s
  useEffect(() => {
    if (!open || !activeHighlightId) return;
    const scrollTimer = window.setTimeout(() => {
      const el = cardRefs.current[activeHighlightId];
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    }, 180);
    const clearTimer = window.setTimeout(() => {
      setActiveHighlightId((prev) => (prev === activeHighlightId ? null : prev));
    }, 2600);
    return () => {
      window.clearTimeout(scrollTimer);
      window.clearTimeout(clearTimer);
    };
  }, [open, activeHighlightId, category]);

  // Global Escape handler
  useEffect(() => {
    if (!open) return;
    const onEsc = () => onClose();
    window.addEventListener('cineforge:escape', onEsc);
    return () => window.removeEventListener('cineforge:escape', onEsc);
  }, [open, onClose]);

  const currentMeta = CATEGORY_META.find((c) => c.key === category) ?? CATEGORY_META[0];
  const currentItems = draft[category];
  const totalCount =
    draft.characters.length + draft.scenes.length + draft.props.length;

  const handleAddItem = () => {
    const newItem: AssetItem = {
      id: uid(),
      name:
        category === 'characters'
          ? '新角色'
          : category === 'scenes'
            ? '新场景'
            : '新道具',
      subtitle: '',
      description: '',
      visualPrompt: '',
    };
    setDraft((prev) => ({ ...prev, [category]: [newItem, ...prev[category]] }));
    setDirty(true);
    setActiveHighlightId(newItem.id);
  };

  const handleUpdateItem = (id: string, patch: Partial<AssetItem>) => {
    setDraft((prev) => ({
      ...prev,
      [category]: prev[category].map((item) =>
        item.id === id ? { ...item, ...patch } : item
      ),
    }));
    setDirty(true);
  };

  const handleDeleteItem = (id: string) => {
    setDraft((prev) => ({
      ...prev,
      [category]: prev[category].filter((item) => item.id !== id),
    }));
    setDirty(true);
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      await onSaveBible(draft);
      setDirty(false);
    } catch (err) {
      onToast(
        `保存视觉圣经失败：${err instanceof Error ? err.message : String(err)}`,
        'error'
      );
    } finally {
      setSaving(false);
    }
  };

  const handleCopyPrompt = async (item: AssetItem) => {
    const text = (
      item.visualPrompt?.trim() ||
      [item.name, item.subtitle, item.description].filter(Boolean).join('\n')
    ).trim();
    if (!text) {
      onToast('当前项暂无可复制的提示词', 'warn');
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(item.id);
      window.setTimeout(
        () => setCopiedId((prev) => (prev === item.id ? null : prev)),
        1500
      );
      onToast(
        item.visualPrompt?.trim() ? '已复制视觉提示词' : '已复制资产描述',
        'ok'
      );
    } catch {
      onToast('复制失败，请手动选中文本', 'warn');
    }
  };

  const handleGenerateRef = async (item: AssetItem) => {
    if (!hasImageConfig) {
      onOpenEngineConfig();
      return;
    }
    setGeneratingId(item.id);
    try {
      await onGenerateReferenceImage(item);
    } catch (err) {
      onToast(
        `生成参考图失败：${err instanceof Error ? err.message : String(err)}`,
        'error'
      );
    } finally {
      setGeneratingId((prev) => (prev === item.id ? null : prev));
    }
  };

  return (
    <AnimatePresence>
      {open ? (
        <div
          className="no-print fixed inset-0 z-50 flex justify-end"
          role="dialog"
          aria-modal="true"
          aria-label="视觉圣经"
        >
          {/* Backdrop */}
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.2, ease: DIRECTOR_EASE }}
            onClick={onClose}
            className="absolute inset-0 bg-black/30 backdrop-blur-[2px]"
          />

          {/* Right-sliding Editorial Drawer */}
          <motion.aside
            variants={DRAWER_VARIANTS}
            initial="initial"
            animate="animate"
            exit="exit"
            className="relative z-10 flex h-full w-full max-w-[700px] flex-col border-l border-[var(--color-border)] bg-[var(--color-paper)] shadow-2xl"
          >
            {/* Header */}
            <header className="flex shrink-0 items-start justify-between gap-4 border-b border-[var(--color-border)] bg-[var(--color-surface)] px-6 py-4">
              <div className="min-w-0">
                <div className="flex items-center gap-2.5">
                  <h2 className="font-display text-[20px] font-semibold leading-tight text-[var(--color-ink)]">
                    视觉圣经
                  </h2>
                  <StatusPill tone="neutral">{totalCount} 项锚点</StatusPill>
                  {dirty ? <StatusPill tone="warn">有未保存修改</StatusPill> : null}
                </div>
                <p className="mt-1 text-[12px] text-[var(--color-ink-muted)]">
                  维护角色造型、场景美术与关键道具，统一分镜与图/视生成视觉锚点
                </p>
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                <EditorialButton
                  variant="secondary"
                  size="sm"
                  disabled={isExtracting}
                  icon={
                    isExtracting ? (
                      <FilmSprocketPulse />
                    ) : (
                      <Sparkles className="h-3.5 w-3.5" />
                    )
                  }
                  onClick={() => void onExtractFromScript()}
                >
                  {isExtracting ? '提取中…' : 'AI 重新提取'}
                </EditorialButton>
                <EditorialButton
                  variant="primary"
                  size="sm"
                  loading={saving}
                  disabled={!dirty || isExtracting}
                  icon={<Save className="h-3.5 w-3.5" />}
                  onClick={() => void handleSave()}
                >
                  保存
                </EditorialButton>
                <button
                  type="button"
                  onClick={onClose}
                  aria-label="关闭视觉圣经"
                  className="ml-1 inline-flex h-8 w-8 items-center justify-center rounded-[5px] text-[var(--color-ink-muted)] transition-colors hover:bg-[var(--color-paper-muted)] hover:text-[var(--color-ink)] cursor-pointer"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </header>

            {/* Category Tabs & Add Button */}
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-[var(--color-border)] bg-[var(--color-surface)] px-6 py-2.5">
              <div className="inline-flex items-center gap-1 rounded-[6px] border border-[var(--color-border)] bg-[var(--color-paper-muted)] p-0.5">
                {CATEGORY_META.map((tab) => {
                  const Icon = tab.icon;
                  const active = tab.key === category;
                  const count = draft[tab.key].length;
                  return (
                    <button
                      key={tab.key}
                      type="button"
                      onClick={() => setCategory(tab.key)}
                      className={`inline-flex h-7 items-center gap-1.5 rounded-[4px] px-3 text-[12px] transition-colors cursor-pointer ${
                        active
                          ? 'border border-[var(--color-border)] bg-[var(--color-surface)] font-medium text-[var(--color-ink)] shadow-[0_1px_2px_rgba(0,0,0,0.06)]'
                          : 'border border-transparent text-[var(--color-ink-muted)] hover:text-[var(--color-ink)]'
                      }`}
                    >
                      <Icon className="h-3.5 w-3.5" />
                      {tab.label}
                      <span className="font-mono-tabular text-[11px] opacity-75">
                        {count}
                      </span>
                    </button>
                  );
                })}
              </div>

              <EditorialButton
                variant="secondary"
                size="sm"
                icon={<Plus className="h-3.5 w-3.5" />}
                onClick={handleAddItem}
              >
                新增{currentMeta.label}
              </EditorialButton>
            </div>

            {/* Cards List */}
            <div className="flex-1 overflow-y-auto px-6 py-5">
              {currentItems.length === 0 ? (
                <div className="rounded-[6px] border border-dashed border-[var(--color-border-strong)] bg-[var(--color-surface)]/70 px-6 py-12 text-center">
                  <p className="text-[13px] text-[var(--color-ink-muted)]">
                    {currentMeta.emptyText}
                  </p>
                  <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
                    <EditorialButton
                      variant="primary"
                      size="sm"
                      disabled={isExtracting}
                      icon={
                        isExtracting ? (
                          <FilmSprocketPulse />
                        ) : (
                          <Sparkles className="h-3.5 w-3.5" />
                        )
                      }
                      onClick={() => void onExtractFromScript()}
                    >
                      AI 重新提取
                    </EditorialButton>
                    <EditorialButton
                      variant="secondary"
                      size="sm"
                      icon={<Plus className="h-3.5 w-3.5" />}
                      onClick={handleAddItem}
                    >
                      手动新增{currentMeta.label}
                    </EditorialButton>
                  </div>
                </div>
              ) : (
                <div className="space-y-4">
                  {currentItems.map((item) => {
                    const isHighlighted = activeHighlightId === item.id;
                    const isGenerating = generatingId === item.id;
                    return (
                      <div
                        key={item.id}
                        ref={(el) => {
                          cardRefs.current[item.id] = el;
                        }}
                        className={`editorial-card space-y-3 rounded-[6px] p-4 transition-colors ${
                          isHighlighted
                            ? 'asset-matched-glow border-[var(--color-accent)] bg-[var(--color-accent-soft)]/25'
                            : 'border-[var(--color-border)]'
                        }`}
                      >
                        <div className="flex items-start justify-between gap-3">
                          <div className="min-w-0 flex-1 space-y-1">
                            <input
                              type="text"
                              value={item.name}
                              onChange={(e) =>
                                handleUpdateItem(item.id, { name: e.target.value })
                              }
                              aria-label="资产名称"
                              className="w-full bg-transparent font-display text-[17px] font-semibold text-[var(--color-ink)] focus:outline-none"
                            />
                            <input
                              type="text"
                              value={item.subtitle ?? ''}
                              onChange={(e) =>
                                handleUpdateItem(item.id, { subtitle: e.target.value })
                              }
                              placeholder={currentMeta.subtitlePlaceholder}
                              aria-label="资产副标题"
                              className="w-full bg-transparent text-[12px] text-[var(--color-ink-muted)] placeholder:text-[var(--color-ink-muted)]/60 focus:outline-none"
                            />
                          </div>

                          <div className="flex shrink-0 items-center gap-1">
                            <button
                              type="button"
                              title="复制视觉提示词"
                              onClick={() => void handleCopyPrompt(item)}
                              className="inline-flex h-7 items-center gap-1 rounded-[4px] border border-[var(--color-border)] bg-[var(--color-paper)] px-2 text-[11px] text-[var(--color-ink-muted)] transition-colors hover:bg-[var(--color-paper-muted)] hover:text-[var(--color-ink)] cursor-pointer"
                            >
                              {copiedId === item.id ? (
                                <Check className="h-3 w-3 text-[var(--color-ok)]" />
                              ) : (
                                <Copy className="h-3 w-3" />
                              )}
                              复制
                            </button>
                            <button
                              type="button"
                              title="删除此项"
                              onClick={() => handleDeleteItem(item.id)}
                              className="inline-flex h-7 w-7 items-center justify-center rounded-[4px] text-[var(--color-ink-muted)] transition-colors hover:bg-[var(--color-danger-soft)] hover:text-[var(--color-danger)] cursor-pointer"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </div>

                        <div className="space-y-2.5 border-t border-[var(--color-border)] pt-3">
                          <div>
                            <label className="mb-1 block text-[11px] font-medium text-[var(--color-ink-muted)]">
                              美术与叙事设定
                            </label>
                            <textarea
                              rows={2}
                              value={item.description}
                              onChange={(e) =>
                                handleUpdateItem(item.id, { description: e.target.value })
                              }
                              placeholder="外形特征、服装色彩、空间气氛或剧情作用…"
                              className="w-full resize-y rounded-[4px] border border-[var(--color-border)] bg-[var(--color-paper)] px-2.5 py-1.5 text-[13px] leading-[20px] text-[var(--color-ink)] placeholder:text-[var(--color-ink-muted)]/55 focus:border-[var(--color-accent)] focus:outline-none"
                            />
                          </div>

                          <div>
                            <label className="mb-1 block text-[11px] font-medium text-[var(--color-ink-muted)]">
                              视觉提示词
                            </label>
                            <textarea
                              rows={2}
                              value={item.visualPrompt ?? ''}
                              onChange={(e) =>
                                handleUpdateItem(item.id, {
                                  visualPrompt: e.target.value,
                                })
                              }
                              placeholder="可直接复制给图像或视频模型的光影、材质与构图描述…"
                              className="w-full resize-y rounded-[4px] border border-[var(--color-border)] bg-[var(--color-paper)] px-2.5 py-1.5 font-mono text-[12px] leading-[18px] text-[var(--color-ink-muted)] placeholder:text-[var(--color-ink-muted)]/55 focus:border-[var(--color-accent)] focus:outline-none"
                            />
                          </div>

                          <div className="flex items-center justify-between gap-2 pt-0.5">
                            <span className="text-[11px] text-[var(--color-ink-muted)]">
                              {hasImageConfig
                                ? '将依据视觉提示词生成定妆参考图'
                                : '尚未配置生图引擎，点击右侧前往设置'}
                            </span>
                            <EditorialButton
                              variant={hasImageConfig ? 'secondary' : 'ghost'}
                              size="sm"
                              disabled={isGenerating}
                              icon={
                                isGenerating ? (
                                  <FilmSprocketPulse />
                                ) : (
                                  <ImagePlus className="h-3.5 w-3.5" />
                                )
                              }
                              onClick={() => void handleGenerateRef(item)}
                            >
                              {isGenerating ? '生成中…' : '生成参考图'}
                            </EditorialButton>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Footer */}
            <footer className="flex shrink-0 items-center justify-between gap-3 border-t border-[var(--color-border)] bg-[var(--color-surface)] px-6 py-3 text-[12px]">
              <span className="text-[var(--color-ink-muted)]">
                {dirty
                  ? '存在未保存修改，关闭前请点击保存'
                  : `角色 ${draft.characters.length} · 场景 ${draft.scenes.length} · 道具 ${draft.props.length}`}
              </span>
              <div className="flex items-center gap-2">
                {dirty ? (
                  <>
                    <EditorialButton
                      variant="ghost"
                      size="sm"
                      disabled={saving}
                      onClick={() => {
                        setDraft(cloneBible(bible));
                        setDirty(false);
                      }}
                    >
                      还原修改
                    </EditorialButton>
                    <EditorialButton
                      variant="primary"
                      size="sm"
                      loading={saving}
                      icon={<Save className="h-3.5 w-3.5" />}
                      onClick={() => void handleSave()}
                    >
                      保存更改
                    </EditorialButton>
                  </>
                ) : null}
              </div>
            </footer>
          </motion.aside>
        </div>
      ) : null}
    </AnimatePresence>
  );
}
