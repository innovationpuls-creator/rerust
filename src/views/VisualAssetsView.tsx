import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Check,
  Copy,
  Layers,
  MapPin,
  Package,
  Plus,
  Save,
  Sparkles,
  Square,
  Trash2,
  User,
} from 'lucide-react';
import {
  EditorialButton,
  EditorialCard,
  EmptySheetState,
  StatusPill,
} from '../components/EditorialPrimitives';
import { streamPiGeneration, type StreamPiHandle } from '../lib/pi';
import {
  getAssetsByTask,
  getRecentScriptTasks,
  loadScriptTask,
  updateAssets,
} from '../lib/tauri';
import type {
  AssetRecord,
  ScriptTaskSummary,
  ThinkingLevel,
  WorkflowTab,
} from '../types/cineforge';

type AssetCategory = 'characters' | 'scenes' | 'props';

interface AssetItem {
  id: string;
  name: string;
  subtitle?: string;
  description: string;
  visualPrompt?: string;
}

interface AssetBibleState {
  characters: AssetItem[];
  scenes: AssetItem[];
  props: AssetItem[];
}

export interface VisualAssetsViewProps {
  activeTaskId: string | null;
  onSelectTask: (taskId: string | null, title?: string | null) => void;
  onNavigateTab: (tab: WorkflowTab) => void;
  activeProvider: string | null;
  activeModel: string | null;
  thinkingLevel: ThinkingLevel;
  temperature: number;
  providerConnected: boolean;
  onStreamStateChange: (state: {
    isStreaming: boolean;
    thinking: string;
    durationSec?: number | null;
    lastTokens?: number;
    lastCostUsd?: number;
  }) => void;
  onRefreshUsage: () => Promise<void>;
  onToast: (message: string, tone?: 'ok' | 'warn' | 'error' | 'info') => void;
}

const CATEGORY_META: Array<{
  key: AssetCategory;
  label: string;
  icon: typeof User;
  emptyText: string;
}> = [
  {
    key: 'characters',
    label: '角色',
    icon: User,
    emptyText: '尚未提取角色档案，可点击「Pi AI 提取资产」或手动新增。',
  },
  {
    key: 'scenes',
    label: '场景',
    icon: MapPin,
    emptyText: '尚未提取场景美术设定，可点击「Pi AI 提取资产」或手动新增。',
  },
  {
    key: 'props',
    label: '道具',
    icon: Package,
    emptyText: '尚未提取关键道具，可点击「Pi AI 提取资产」或手动新增。',
  },
];

function uid(): string {
  return `asset_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
}

function normalizeAssetList(raw: unknown): AssetItem[] {
  if (!Array.isArray(raw)) return [];
  const items: AssetItem[] = [];
  raw.forEach((entry, idx) => {
    if (typeof entry === 'string') {
      items.push({ id: uid() + idx, name: entry, subtitle: '', description: '', visualPrompt: '' });
      return;
    }
    if (!entry || typeof entry !== 'object') return;
    const obj = entry as Record<string, unknown>;
    items.push({
      id: String(obj.id || uid() + idx),
      name: String(obj.name || obj.title || `未命名项 ${idx + 1}`),
      subtitle: obj.role
        ? String(obj.role)
        : obj.subtitle
          ? String(obj.subtitle)
          : obj.category
            ? String(obj.category)
            : '',
      description: String(obj.description || obj.summary || obj.details || ''),
      visualPrompt: String(obj.visualPrompt || obj.prompt || obj.appearance || ''),
    });
  });
  return items;
}

function parseAssetsFromRecords(records: AssetRecord[]): AssetBibleState {
  const state: AssetBibleState = { characters: [], scenes: [], props: [] };
  for (const rec of records) {
    let parsed: unknown = rec.assetData;
    if (!parsed && rec.assetDataJson) {
      try {
        parsed = JSON.parse(rec.assetDataJson);
      } catch {
        parsed = [];
      }
    }
    const listInput =
      parsed == null || parsed === ''
        ? []
        : Array.isArray(parsed)
          ? parsed
          : [parsed];
    const items = normalizeAssetList(listInput);
    if (rec.assetType === 'character' || rec.assetType === 'characters') {
      state.characters.push(...items);
    } else if (rec.assetType === 'scene' || rec.assetType === 'scenes') {
      state.scenes.push(...items);
    } else if (rec.assetType === 'prop' || rec.assetType === 'props') {
      state.props.push(...items);
    }
  }
  return state;
}

function extractJsonObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  try {
    const parsed = JSON.parse(candidate);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    const first = candidate.indexOf('{');
    const last = candidate.lastIndexOf('}');
    if (first >= 0 && last > first) {
      try {
        const parsed = JSON.parse(candidate.slice(first, last + 1));
        return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
      } catch {
        return null;
      }
    }
    return null;
  }
}

export function VisualAssetsView({
  activeTaskId,
  onSelectTask,
  onNavigateTab,
  activeProvider,
  activeModel,
  thinkingLevel,
  temperature,
  providerConnected,
  onStreamStateChange,
  onRefreshUsage,
  onToast,
}: VisualAssetsViewProps) {
  const [tasks, setTasks] = useState<ScriptTaskSummary[]>([]);
  const [category, setCategory] = useState<AssetCategory>('characters');
  const [bible, setBible] = useState<AssetBibleState>({
    characters: [],
    scenes: [],
    props: [],
  });
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [isStreaming, setIsStreaming] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const streamHandleRef = useRef<StreamPiHandle | null>(null);
  const streamStartRef = useRef<number>(0);

  const loadTasks = useCallback(async () => {
    try {
      const list = await getRecentScriptTasks();
      setTasks(list);
      if (!activeTaskId && list.length > 0) {
        onSelectTask(list[0].taskId, list[0].projectName);
      }
    } catch {
      setTasks([]);
    }
  }, [activeTaskId, onSelectTask]);

  useEffect(() => {
    void loadTasks();
  }, [loadTasks]);

  useEffect(() => {
    if (!activeTaskId) {
      setBible({ characters: [], scenes: [], props: [] });
      return;
    }
    let cancelled = false;
    setLoading(true);
    void getAssetsByTask(activeTaskId)
      .then((records) => {
        if (!cancelled) {
          setBible(parseAssetsFromRecords(records));
          setDirty(false);
        }
      })
      .catch(() => {
        if (!cancelled) setBible({ characters: [], scenes: [], props: [] });
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeTaskId]);

  useEffect(() => {
    return () => {
      if (streamHandleRef.current) {
        void streamHandleRef.current.abort();
      }
    };
  }, []);

  const persistBible = useCallback(
    async (taskId: string, nextBible: AssetBibleState) => {
      setSaving(true);
      try {
        await updateAssets(
          taskId,
          JSON.stringify(nextBible.characters),
          JSON.stringify(nextBible.scenes),
          JSON.stringify(nextBible.props)
        );
        setDirty(false);
        onToast('视觉资产圣经已保存', 'ok');
      } catch (err) {
        onToast(`保存资产失败：${err instanceof Error ? err.message : String(err)}`, 'error');
      } finally {
        setSaving(false);
      }
    },
    [onToast]
  );

  const handleExtractWithPi = async () => {
    if (!activeTaskId) return;
    if (!activeProvider || !activeModel || !providerConnected) {
      onToast('请先前往「模型与鉴权」配置可用模型', 'warn');
      onNavigateTab('models');
      return;
    }

    let scriptBody = '';
    try {
      const detail = await loadScriptTask(activeTaskId);
      scriptBody =
        detail?.scriptBody ||
        detail?.body ||
        detail?.content ||
        (Array.isArray(detail?.sections)
          ? detail.sections.map((s) => `${s.title ?? ''}\n${s.content ?? ''}`).join('\n\n')
          : '') ||
        detail?.inputSummary ||
        '';
    } catch (err) {
      onToast(`读取剧本正文失败：${err instanceof Error ? err.message : String(err)}`, 'error');
      return;
    }

    if (!scriptBody.trim()) {
      onToast('当前任务暂无剧本正文，请先在「剧本工作坊」定稿', 'warn');
      return;
    }

    setIsStreaming(true);
    streamStartRef.current = Date.now();
    onStreamStateChange({ isStreaming: true, thinking: '', durationSec: null });

    const systemPrompt =
      '你是影视美术指导与制片统筹。请从剧本中精准提取角色、场景与关键道具，严格输出 JSON 对象，不要包含额外解释文字。';
    const userPrompt = [
      '请提取以下剧本的视觉资产，返回严格 JSON：',
      '{"characters":[{"name":"","role":"","description":"","visualPrompt":""}],"scenes":[{"name":"","category":"","description":"","visualPrompt":""}],"props":[{"name":"","category":"","description":"","visualPrompt":""}]}',
      '其中 visualPrompt 为可用于图像生成的英文或中文视觉描述，强调光影、材质、服装与空间细节。',
      `【剧本正文】\n${scriptBody.slice(0, 14000)}`,
    ].join('\n\n');

    const handle = streamPiGeneration({
      sessionKey: `assets:${activeTaskId}`,
      provider: activeProvider,
      modelId: activeModel,
      systemPrompt,
      messages: [{ role: 'user', content: userPrompt, timestamp: Date.now() }],
      thinkingLevel,
      temperature,
      onThinkingDelta: (_d, acc) => {
        onStreamStateChange({
          isStreaming: true,
          thinking: acc,
          durationSec: (Date.now() - streamStartRef.current) / 1000,
        });
      },
    });
    streamHandleRef.current = handle;

    try {
      const result = await handle.promise;
      const durationSec = (Date.now() - streamStartRef.current) / 1000;
      onStreamStateChange({
        isStreaming: false,
        thinking: result.thinking,
        durationSec,
        lastTokens: result.usage?.totalTokens,
        lastCostUsd: result.usage?.cost?.total,
      });
      await onRefreshUsage();

      if (result.status === 'aborted') {
        onToast('已中断资产提取', 'info');
        return;
      }

      const parsed = extractJsonObject(result.text);
      if (!parsed) {
        onToast('未能解析模型返回的 JSON 结构，请重试或调整思考深度', 'error');
        return;
      }

      const nextBible: AssetBibleState = {
        characters: normalizeAssetList(parsed.characters),
        scenes: normalizeAssetList(parsed.scenes),
        props: normalizeAssetList(parsed.props),
      };
      setBible(nextBible);
      await persistBible(activeTaskId, nextBible);
      onToast(
        `已提取 ${nextBible.characters.length} 角色 · ${nextBible.scenes.length} 场景 · ${nextBible.props.length} 道具`,
        'ok'
      );
    } catch (err) {
      onStreamStateChange({
        isStreaming: false,
        thinking: '',
        durationSec: (Date.now() - streamStartRef.current) / 1000,
      });
      onToast(`提取失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      streamHandleRef.current = null;
      setIsStreaming(false);
    }
  };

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
    setBible((prev) => ({ ...prev, [category]: [newItem, ...prev[category]] }));
    setDirty(true);
  };

  const handleUpdateItem = (id: string, patch: Partial<AssetItem>) => {
    setBible((prev) => ({
      ...prev,
      [category]: prev[category].map((item) => (item.id === id ? { ...item, ...patch } : item)),
    }));
    setDirty(true);
  };

  const handleDeleteItem = (id: string) => {
    setBible((prev) => ({
      ...prev,
      [category]: prev[category].filter((item) => item.id !== id),
    }));
    setDirty(true);
  };

  const handleCopy = async (item: AssetItem) => {
    const text = [item.name, item.subtitle, item.description, item.visualPrompt]
      .filter(Boolean)
      .join('\n');
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(item.id);
      window.setTimeout(() => setCopiedId((prev) => (prev === item.id ? null : prev)), 1500);
      onToast('已复制资产描述', 'ok');
    } catch {
      onToast('复制失败，请手动选中文本', 'warn');
    }
  };

  const currentItems = bible[category];
  const meta = CATEGORY_META.find((c) => c.key === category) ?? CATEGORY_META[0];

  return (
    <main className="flex-1 overflow-y-auto bg-paper px-6 py-8 lg:px-10">
      <div className="mx-auto max-w-[920px] space-y-6">
        {/* Header */}
        <header className="flex flex-wrap items-end justify-between gap-4 border-b border-paper-border pb-5">
          <div>
            <span className="text-[12px] font-medium tracking-[0.06em] text-accent">
              ASSET BIBLE
            </span>
            <h1 className="script-heading mt-1">视觉资产圣经</h1>
            <p className="mt-1 text-[13px] text-ink-muted">
              集中维护角色造型、场景美术与核心道具，为分镜和图/视提示词提供统一视觉锚点。
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {tasks.length > 0 ? (
              <select
                aria-label="选择剧本任务"
                value={activeTaskId ?? ''}
                onChange={(e) => {
                  const found = tasks.find((t) => t.taskId === e.target.value);
                  onSelectTask(e.target.value || null, found?.projectName ?? null);
                }}
                className="h-9 max-w-[200px] rounded-[4px] border border-paper-border bg-surface px-2.5 text-[13px] text-ink focus:border-accent"
              >
                {tasks.map((t) => (
                  <option key={t.taskId} value={t.taskId}>
                    {t.projectName || t.inputSummary.slice(0, 18) || t.taskId}
                  </option>
                ))}
              </select>
            ) : null}

            {isStreaming ? (
              <EditorialButton
                variant="danger"
                size="sm"
                icon={<Square className="h-3 w-3 fill-current" />}
                onClick={() => void streamHandleRef.current?.abort()}
              >
                中断提取
              </EditorialButton>
            ) : (
              <EditorialButton
                variant="primary"
                size="sm"
                disabled={!activeTaskId}
                icon={<Sparkles className="h-3.5 w-3.5" />}
                onClick={() => void handleExtractWithPi()}
              >
                Pi AI 流式提取资产
              </EditorialButton>
            )}

            <EditorialButton
              variant="secondary"
              size="sm"
              loading={saving}
              disabled={!activeTaskId || !dirty}
              icon={<Save className="h-3.5 w-3.5" />}
              onClick={() => activeTaskId && void persistBible(activeTaskId, bible)}
            >
              保存更改
            </EditorialButton>
          </div>
        </header>

        {!activeTaskId ? (
          <EmptySheetState
            eyebrow="NO FINALIZED TASK"
            title="尚无关联的剧本任务"
            description="请先在「剧本工作坊」完成并定稿一个剧本任务，然后即可一键流式提取角色、场景与道具。"
            icon={<Layers className="h-4 w-4" />}
          >
            <EditorialButton
              variant="primary"
              size="sm"
              onClick={() => onNavigateTab('screenplay')}
            >
              前往剧本工作坊
            </EditorialButton>
          </EmptySheetState>
        ) : (
          <>
            {/* Editorial Tabs */}
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="inline-flex items-center gap-1 rounded-[6px] border border-paper-border bg-paper-muted p-1">
                {CATEGORY_META.map((tab) => {
                  const Icon = tab.icon;
                  const active = tab.key === category;
                  const count = bible[tab.key].length;
                  return (
                    <button
                      key={tab.key}
                      type="button"
                      onClick={() => setCategory(tab.key)}
                      className={`inline-flex h-8 items-center gap-1.5 rounded-[4px] px-3 text-[13px] transition-colors cursor-pointer ${
                        active
                          ? 'border border-paper-border bg-surface font-medium text-ink shadow-[0_1px_2px_rgba(0,0,0,0.06)]'
                          : 'border border-transparent text-ink-muted hover:text-ink'
                      }`}
                    >
                      <Icon className="h-3.5 w-3.5" />
                      {tab.label}
                      <span className="font-mono-tabular text-[11px] text-ink-muted">
                        {count}
                      </span>
                    </button>
                  );
                })}
              </div>

              <div className="flex items-center gap-2">
                {dirty ? <StatusPill tone="warn">有未保存修改</StatusPill> : null}
                <EditorialButton
                  variant="secondary"
                  size="sm"
                  icon={<Plus className="h-3.5 w-3.5" />}
                  onClick={handleAddItem}
                >
                  新增{meta.label}
                </EditorialButton>
              </div>
            </div>

            {/* Cards Grid */}
            {loading ? (
              <div className="py-12 text-center text-[13px] text-ink-muted">
                正在加载资产档案…
              </div>
            ) : currentItems.length === 0 ? (
              <EditorialCard tone="surface" padding="lg" className="text-center">
                <p className="text-[13px] text-ink-muted">{meta.emptyText}</p>
              </EditorialCard>
            ) : (
              <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                {currentItems.map((item) => (
                  <EditorialCard key={item.id} padding="md" className="space-y-3">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1 space-y-1.5">
                        <input
                          type="text"
                          value={item.name}
                          onChange={(e) => handleUpdateItem(item.id, { name: e.target.value })}
                          className="w-full bg-transparent font-display text-[17px] font-semibold text-ink focus:outline-none"
                        />
                        <input
                          type="text"
                          value={item.subtitle ?? ''}
                          onChange={(e) =>
                            handleUpdateItem(item.id, { subtitle: e.target.value })
                          }
                          placeholder={
                            category === 'characters'
                              ? '角色定位 / 年龄气质'
                              : category === 'scenes'
                                ? '时空类型（如：夜 · 内景）'
                                : '道具类别 / 归属'
                          }
                          className="w-full bg-transparent text-[12px] text-ink-muted placeholder:text-ink-muted/60 focus:outline-none"
                        />
                      </div>

                      <div className="flex shrink-0 items-center gap-1">
                        <button
                          type="button"
                          title="复制描述"
                          onClick={() => void handleCopy(item)}
                          className="inline-flex h-7 w-7 items-center justify-center rounded-[4px] text-ink-muted hover:bg-paper-muted hover:text-ink cursor-pointer"
                        >
                          {copiedId === item.id ? (
                            <Check className="h-3.5 w-3.5 text-ok" />
                          ) : (
                            <Copy className="h-3.5 w-3.5" />
                          )}
                        </button>
                        <button
                          type="button"
                          title="删除"
                          onClick={() => handleDeleteItem(item.id)}
                          className="inline-flex h-7 w-7 items-center justify-center rounded-[4px] text-ink-muted hover:bg-danger-soft hover:text-danger cursor-pointer"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>

                    <div className="space-y-2.5 border-t border-paper-border pt-3">
                      <div>
                        <label className="mb-1 block text-[11px] font-medium text-ink-muted">
                          美术与叙事设定
                        </label>
                        <textarea
                          rows={3}
                          value={item.description}
                          onChange={(e) =>
                            handleUpdateItem(item.id, { description: e.target.value })
                          }
                          placeholder="外形特征、服装色彩、空间气氛或剧情作用…"
                          className="w-full resize-none rounded-[4px] border border-paper-border bg-paper px-2.5 py-2 text-[13px] leading-[20px] text-ink focus:border-accent"
                        />
                      </div>

                      <div>
                        <label className="mb-1 block text-[11px] font-medium text-ink-muted">
                          视觉提示词（Visual Prompt）
                        </label>
                        <textarea
                          rows={2}
                          value={item.visualPrompt ?? ''}
                          onChange={(e) =>
                            handleUpdateItem(item.id, { visualPrompt: e.target.value })
                          }
                          placeholder="可直接复制给图像/视频模型的光影与材质描述…"
                          className="w-full resize-none rounded-[4px] border border-paper-border bg-paper px-2.5 py-2 font-mono text-[12px] leading-[18px] text-ink-muted focus:border-accent"
                        />
                      </div>
                    </div>
                  </EditorialCard>
                ))}
              </div>
            )}
          </>
        )}
      </div>
    </main>
  );
}
