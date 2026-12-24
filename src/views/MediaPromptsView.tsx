import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Check,
  ClipboardCheck,
  Copy,
  Film,
  Image as ImageIcon,
  Paperclip,
  Save,
  Sparkles,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import {
  EditorialButton,
  EditorialCard,
  SectionLabel,
  StatusPill,
} from '../components/EditorialPrimitives';
import { streamPiGeneration, type StreamPiHandle } from '../lib/pi';
import {
  deleteImageTask,
  deleteVideoTask,
  getRecentImageTasks,
  getRecentVideoTasks,
  saveImagePromptDraft,
  saveVideoPromptDraft,
  selectImageFile,
} from '../lib/tauri';
import type {
  MediaReviewResult,
  MediaTaskSummary,
  PiMessage,
  ThinkingLevel,
  WorkflowTab,
} from '../types/cineforge';

type PromptMode = 'image' | 'video';

export interface MediaPromptsViewProps {
  activeProjectId: string | null;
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

function extractJson(text: string): Record<string, unknown> | null {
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

export function MediaPromptsView({
  activeProjectId,
  onNavigateTab,
  activeProvider,
  activeModel,
  thinkingLevel,
  temperature,
  providerConnected,
  onStreamStateChange,
  onRefreshUsage,
  onToast,
}: MediaPromptsViewProps) {
  const [mode, setMode] = useState<PromptMode>('image');
  const [sourceText, setSourceText] = useState('');
  const [stylePreset, setStylePreset] = useState('自然电影感 · 35mm 胶片柔颗粒 · 暖灰日间光');
  const [focusGoal, setFocusGoal] = useState('');
  const [outputText, setOutputText] = useState('');
  const [streamingText, setStreamingText] = useState('');
  const [isStreaming, setIsStreaming] = useState(false);
  const [isReviewing, setIsReviewing] = useState(false);
  const [reviewResult, setReviewResult] = useState<MediaReviewResult | null>(null);
  const [refImage, setRefImage] = useState<{
    filePath: string;
    base64: string;
    mimeType: string;
  } | null>(null);
  const [imageHistory, setImageHistory] = useState<MediaTaskSummary[]>([]);
  const [videoHistory, setVideoHistory] = useState<MediaTaskSummary[]>([]);
  const [copied, setCopied] = useState(false);
  const [savingDraft, setSavingDraft] = useState(false);

  const handleRef = useRef<StreamPiHandle | null>(null);

  const loadHistory = useCallback(async () => {
    const [imgs, vids] = await Promise.all([
      getRecentImageTasks().catch(() => []),
      getRecentVideoTasks().catch(() => []),
    ]);
    setImageHistory(imgs);
    setVideoHistory(vids);
  }, []);

  useEffect(() => {
    void loadHistory();
  }, [loadHistory]);

  useEffect(() => {
    return () => {
      void handleRef.current?.abort();
    };
  }, []);

  const handlePickImage = async () => {
    try {
      const res = await selectImageFile();
      if (res.cancelled) {
        if (res.error) onToast(res.error, 'error');
        return;
      }
      setRefImage({
        filePath: res.filePath || '参考图',
        base64: res.base64,
        mimeType: res.mimeType || 'image/png',
      });
      onToast('已附加参考图像', 'ok');
    } catch (err) {
      onToast(`选择图片失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    }
  };

  const handleSaveDraft = async () => {
    if (!sourceText.trim()) {
      onToast('请先输入源剧本段落或分镜描述', 'warn');
      return;
    }
    setSavingDraft(true);
    try {
      if (mode === 'image') {
        await saveImagePromptDraft({
          mode: 'single',
          sourceScript: sourceText,
          visualStyle: stylePreset,
          imageGoal: focusGoal,
          projectId: activeProjectId ?? undefined,
        });
      } else {
        await saveVideoPromptDraft({
          mode: 'beat',
          scriptBeats: sourceText,
          videoStyle: stylePreset,
          motionFocus: focusGoal,
          projectId: activeProjectId ?? undefined,
        });
      }
      await loadHistory();
      onToast('草稿已保存至历史记录', 'ok');
    } catch (err) {
      onToast(`保存草稿失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      setSavingDraft(false);
    }
  };

  const handleDeleteHistory = async (taskId: string) => {
    try {
      if (mode === 'image') {
        await deleteImageTask(taskId);
      } else {
        await deleteVideoTask(taskId);
      }
      await loadHistory();
      onToast('已删除历史草稿', 'info');
    } catch (err) {
      onToast(`删除失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    }
  };

  const runGenerate = async (isContinue: boolean) => {
    if (!activeProvider || !activeModel || !providerConnected) {
      onToast('请先前往「模型与鉴权」配置可用模型', 'warn');
      onNavigateTab('models');
      return;
    }
    if (!sourceText.trim() && !isContinue) {
      onToast('请先输入需要转译为提示词的剧本或镜头描述', 'warn');
      return;
    }

    setIsStreaming(true);
    setStreamingText('');
    const startTs = Date.now();
    onStreamStateChange({ isStreaming: true, thinking: '', durationSec: null });

    const systemPrompt =
      mode === 'image'
        ? '你是资深影视概念美术与图像提示词总监。请生成可直接用于 Midjourney / Flux / SD 的结构化分镜图像提示词，包含中文画面说明、英文核心 Prompt、Negative Prompt、景别构图、光线色温与画幅比例。'
        : '你是电影摄影指导与视频动态提示词总监。请生成可直接用于 Runway / Sora / Seedance 的动态分镜提示词，明确起始帧、主体运动轨迹、摄影机运动、速度节奏、光线变化与环境声设计。';

    const promptBody = isContinue
      ? `请紧接以下提示词方案继续补充后续镜头，不要重复已有段落：\n\n${outputText.slice(-2400)}`
      : [
          `视觉基调：${stylePreset}`,
          focusGoal ? `重点要求：${focusGoal}` : '',
          `【剧本 / 镜头描述】\n${sourceText}`,
          mode === 'image'
            ? '请输出 3–5 组高质量静态分镜图像提示词（每组含编号、中文意图、英文 Prompt、光影与比例）。'
            : '请输出 3–5 组连贯的动态视频提示词（每组含编号、时长、运镜指令、主体动作、英文 Prompt 与声音提示）。',
        ]
          .filter(Boolean)
          .join('\n\n');

    const userContent: PiMessage['content'] = refImage
      ? [
          { type: 'text', text: `${promptBody}\n\n（已附带参考图，请继承其构图、色彩与质感气质。）` },
          { type: 'image', data: refImage.base64, mimeType: refImage.mimeType },
        ]
      : promptBody;

    const handle = streamPiGeneration({
      sessionKey: `media-prompts:${mode}:${activeProjectId ?? 'global'}`,
      provider: activeProvider,
      modelId: activeModel,
      systemPrompt,
      messages: [{ role: 'user', content: userContent, timestamp: Date.now() }],
      thinkingLevel,
      temperature,
      onThinkingDelta: (_d, acc) => {
        onStreamStateChange({
          isStreaming: true,
          thinking: acc,
          durationSec: (Date.now() - startTs) / 1000,
        });
      },
      onTextDelta: (_d, acc) => {
        setStreamingText(acc);
      },
    });
    handleRef.current = handle;

    try {
      const result = await handle.promise;
      onStreamStateChange({
        isStreaming: false,
        thinking: result.thinking,
        durationSec: (Date.now() - startTs) / 1000,
        lastTokens: result.usage?.totalTokens,
        lastCostUsd: result.usage?.cost?.total,
      });
      await onRefreshUsage();

      if (result.status === 'aborted') {
        onToast('已中断提示词生成', 'info');
      } else if (result.text.trim()) {
        setOutputText((prev) =>
          isContinue && prev.trim()
            ? `${prev.trim()}\n\n${result.text.trim()}`
            : result.text.trim()
        );
        onToast('提示词方案已生成', 'ok');
      }
    } catch (err) {
      onStreamStateChange({
        isStreaming: false,
        thinking: '',
        durationSec: (Date.now() - startTs) / 1000,
      });
      onToast(`生成失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      handleRef.current = null;
      setIsStreaming(false);
      setStreamingText('');
    }
  };

  const runReview = async () => {
    if (!outputText.trim()) {
      onToast('请先生成或填写提示词后再执行评审', 'warn');
      return;
    }
    if (!activeProvider || !activeModel || !providerConnected) {
      onToast('请先前往「模型与鉴权」配置可用模型', 'warn');
      onNavigateTab('models');
      return;
    }

    setIsReviewing(true);
    const startTs = Date.now();
    onStreamStateChange({ isStreaming: true, thinking: '', durationSec: null });

    const handle = streamPiGeneration({
      sessionKey: `media-review:${mode}`,
      provider: activeProvider,
      modelId: activeModel,
      systemPrompt:
        '你是严格的影视视觉提示词评审专家。请只输出 JSON 对象，评估可控性、镜头语言、光影一致性与可执行度。',
      messages: [
        {
          role: 'user',
          content: [
            `请评审以下${mode === 'image' ? '图像分镜' : '视频动态'}提示词，返回严格 JSON：`,
            '{"score":88,"summary":"一句话结论","dimensions":[{"name":"视觉具体度","score":90,"comment":""},{"name":"光影一致性","score":85,"comment":""},{"name":"可执行度","score":88,"comment":""}],"issues":[{"severity":"medium","message":"","suggestion":""}],"suggestions":[""]}',
            outputText.slice(0, 10000),
          ].join('\n\n'),
          timestamp: Date.now(),
        },
      ],
      thinkingLevel,
      temperature: 0.2,
      onThinkingDelta: (_d, acc) => {
        onStreamStateChange({
          isStreaming: true,
          thinking: acc,
          durationSec: (Date.now() - startTs) / 1000,
        });
      },
    });
    handleRef.current = handle;

    try {
      const result = await handle.promise;
      onStreamStateChange({
        isStreaming: false,
        thinking: result.thinking,
        durationSec: (Date.now() - startTs) / 1000,
        lastTokens: result.usage?.totalTokens,
        lastCostUsd: result.usage?.cost?.total,
      });
      await onRefreshUsage();

      const parsed = extractJson(result.text);
      if (parsed && typeof parsed.score === 'number') {
        setReviewResult(parsed as MediaReviewResult);
        onToast(`评审完成：${parsed.score} / 100`, 'ok');
      } else {
        setReviewResult({
          score: 0,
          summary: result.text.trim().slice(0, 300),
          issues: [],
          suggestions: [],
        });
      }
    } catch (err) {
      onStreamStateChange({ isStreaming: false, thinking: '' });
      onToast(`评审失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      handleRef.current = null;
      setIsReviewing(false);
    }
  };

  const handleCopyOutput = async () => {
    try {
      await navigator.clipboard.writeText(outputText);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
      onToast('已复制全部提示词', 'ok');
    } catch {
      onToast('复制失败', 'warn');
    }
  };

  const history = mode === 'image' ? imageHistory : videoHistory;

  return (
    <main className="flex-1 overflow-y-auto bg-[#FAF8F5] px-6 py-8 lg:px-10">
      <div className="mx-auto max-w-[960px] space-y-6">
        {/* Header */}
        <header className="flex flex-wrap items-end justify-between gap-4 border-b border-[#E5E0D8] pb-5">
          <div>
            <span className="text-[12px] font-medium tracking-[0.06em] text-[#8C3B2B]">
              MEDIA PROMPTS
            </span>
            <h1 className="script-heading mt-1">图/视提示词工坊</h1>
            <p className="mt-1 text-[13px] text-[#57534E]">
              在图像静态构图与视频动态运镜之间切换，结合参考图与 Pi AI 评审精雕细琢提示词。
            </p>
          </div>

          <div className="inline-flex rounded-[6px] border border-[#E5E0D8] bg-[#F2EFE9] p-1">
            <button
              type="button"
              onClick={() => setMode('image')}
              className={`inline-flex h-8 items-center gap-1.5 rounded-[4px] px-3 text-[13px] cursor-pointer ${
                mode === 'image'
                  ? 'border border-[#E5E0D8] bg-[#FFFFFF] font-medium text-[#1C1917] shadow-[0_1px_2px_rgba(28,25,23,0.05)]'
                  : 'border border-transparent text-[#57534E] hover:text-[#1C1917]'
              }`}
            >
              <ImageIcon className="h-3.5 w-3.5" />
              图像分镜提示词
            </button>
            <button
              type="button"
              onClick={() => setMode('video')}
              className={`inline-flex h-8 items-center gap-1.5 rounded-[4px] px-3 text-[13px] cursor-pointer ${
                mode === 'video'
                  ? 'border border-[#E5E0D8] bg-[#FFFFFF] font-medium text-[#1C1917] shadow-[0_1px_2px_rgba(28,25,23,0.05)]'
                  : 'border border-transparent text-[#57534E] hover:text-[#1C1917]'
              }`}
            >
              <Film className="h-3.5 w-3.5" />
              视频动态提示词
            </button>
          </div>
        </header>

        <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
          {/* Input Column */}
          <div className="space-y-4 lg:col-span-5">
            <EditorialCard padding="md" className="space-y-4">
              <div>
                <label className="mb-1.5 block text-[12px] font-medium text-[#57534E]">
                  {mode === 'image' ? '剧本段落或分镜意图' : '分镜节拍与动作描述'}
                </label>
                <textarea
                  rows={7}
                  value={sourceText}
                  onChange={(e) => setSourceText(e.target.value)}
                  placeholder={
                    mode === 'image'
                      ? '粘贴要转化为静态画面的剧本段落、场景与情绪要点…'
                      : '粘贴需要转化为动态视频的镜头节拍、人物动作与转场意图…'
                  }
                  className="w-full resize-y rounded-[4px] border border-[#E5E0D8] bg-[#FAF8F5] px-3 py-2.5 text-[13px] leading-[21px] text-[#1C1917] focus:border-[#8C3B2B]"
                />
              </div>

              <div>
                <label className="mb-1.5 block text-[12px] font-medium text-[#57534E]">
                  视觉风格 / 影调参考
                </label>
                <input
                  type="text"
                  value={stylePreset}
                  onChange={(e) => setStylePreset(e.target.value)}
                  className="h-9 w-full rounded-[4px] border border-[#E5E0D8] bg-[#FAF8F5] px-3 text-[13px] text-[#1C1917] focus:border-[#8C3B2B]"
                />
              </div>

              <div>
                <label className="mb-1.5 block text-[12px] font-medium text-[#57534E]">
                  {mode === 'image' ? '出图目标（可选）' : '运镜重点（可选）'}
                </label>
                <input
                  type="text"
                  value={focusGoal}
                  onChange={(e) => setFocusGoal(e.target.value)}
                  placeholder={
                    mode === 'image'
                      ? '例如：16:9 电影关键帧，保留人物面部质感'
                      : '例如：缓慢推进 + 手持呼吸感，避免大幅度摇镜'
                  }
                  className="h-9 w-full rounded-[4px] border border-[#E5E0D8] bg-[#FAF8F5] px-3 text-[13px] text-[#1C1917] focus:border-[#8C3B2B]"
                />
              </div>

              {/* Reference Image Attachment */}
              <div className="space-y-2 border-t border-[#E5E0D8] pt-3">
                <div className="flex items-center justify-between">
                  <span className="text-[12px] font-medium text-[#57534E]">参考图像</span>
                  <button
                    type="button"
                    onClick={() => void handlePickImage()}
                    className="inline-flex items-center gap-1 text-[12px] text-[#8C3B2B] hover:underline cursor-pointer"
                  >
                    <Paperclip className="h-3 w-3" />
                    选择图片
                  </button>
                </div>
                {refImage ? (
                  <div className="flex items-center gap-3 rounded-[4px] border border-[#E5E0D8] bg-[#FAF8F5] p-2">
                    <img
                      src={`data:${refImage.mimeType};base64,${refImage.base64}`}
                      alt="参考图像"
                      className="h-12 w-12 rounded-[3px] object-cover border border-[#E5E0D8]"
                    />
                    <span className="min-w-0 flex-1 truncate text-[12px] text-[#57534E]">
                      {refImage.filePath.split(/[\\/]/).pop()}
                    </span>
                    <button
                      type="button"
                      onClick={() => setRefImage(null)}
                      className="rounded p-1 text-[#57534E] hover:bg-[#F2EFE9] cursor-pointer"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ) : (
                  <p className="text-[12px] text-[#57534E]/80">
                    可选附加风格参考帧，多模态模型将参考其影调与构图。
                  </p>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2 pt-1">
                {isStreaming || isReviewing ? (
                  <EditorialButton
                    variant="danger"
                    size="sm"
                    icon={<Square className="h-3 w-3 fill-current" />}
                    onClick={() => void handleRef.current?.abort()}
                  >
                    中断
                  </EditorialButton>
                ) : (
                  <EditorialButton
                    variant="primary"
                    size="sm"
                    icon={<Sparkles className="h-3.5 w-3.5" />}
                    onClick={() => void runGenerate(false)}
                  >
                    生成提示词
                  </EditorialButton>
                )}
                <EditorialButton
                  variant="secondary"
                  size="sm"
                  loading={savingDraft}
                  icon={<Save className="h-3.5 w-3.5" />}
                  onClick={() => void handleSaveDraft()}
                >
                  存草稿
                </EditorialButton>
              </div>
            </EditorialCard>

            {/* Draft History */}
            <EditorialCard padding="sm" className="space-y-2.5">
              <SectionLabel>最近{mode === 'image' ? '图像' : '视频'}草稿</SectionLabel>
              {history.length === 0 ? (
                <p className="text-[12px] text-[#57534E]">暂无历史记录。</p>
              ) : (
                <div className="divide-y divide-[#E5E0D8]">
                  {history.slice(0, 6).map((item) => (
                    <div
                      key={item.taskId}
                      className="flex items-center justify-between gap-2 py-2"
                    >
                      <button
                        type="button"
                        onClick={() => {
                          setSourceText(
                            mode === 'image'
                              ? item.sourceScript || ''
                              : item.scriptBeats || ''
                          );
                          setStylePreset(
                            mode === 'image'
                              ? item.visualStyle || stylePreset
                              : item.videoStyle || stylePreset
                          );
                          setFocusGoal(
                            mode === 'image'
                              ? item.imageGoal || ''
                              : item.motionFocus || ''
                          );
                        }}
                        className="min-w-0 flex-1 text-left cursor-pointer"
                      >
                        <div className="truncate text-[12px] font-medium text-[#1C1917]">
                          {(mode === 'image' ? item.sourceScript : item.scriptBeats)?.slice(
                            0,
                            28
                          ) || item.projectName || '未命名草稿'}
                        </div>
                        <div className="font-mono-tabular text-[11px] text-[#57534E]">
                          {(item.updatedAt || '').replace('T', ' ').slice(0, 16)}
                        </div>
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleDeleteHistory(item.taskId)}
                        className="rounded p-1 text-[#57534E] hover:text-[#B91C1C] cursor-pointer"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </EditorialCard>
          </div>

          {/* Output & Review Column */}
          <div className="space-y-4 lg:col-span-7">
            <EditorialCard padding="md" className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E5E0D8] pb-3">
                <SectionLabel>
                  {mode === 'image' ? '图像提示词结果' : '视频提示词结果'}
                </SectionLabel>
                <div className="flex items-center gap-2">
                  {outputText.trim() && !isStreaming ? (
                    <>
                      <EditorialButton
                        variant="ghost"
                        size="sm"
                        onClick={() => void runGenerate(true)}
                      >
                        继续生成
                      </EditorialButton>
                      <EditorialButton
                        variant="secondary"
                        size="sm"
                        loading={isReviewing}
                        icon={<ClipboardCheck className="h-3.5 w-3.5" />}
                        onClick={() => void runReview()}
                      >
                        Pi AI 评审
                      </EditorialButton>
                      <EditorialButton
                        variant="secondary"
                        size="sm"
                        icon={
                          copied ? (
                            <Check className="h-3.5 w-3.5 text-[#15803D]" />
                          ) : (
                            <Copy className="h-3.5 w-3.5" />
                          )
                        }
                        onClick={() => void handleCopyOutput()}
                      >
                        复制
                      </EditorialButton>
                    </>
                  ) : null}
                </div>
              </div>

              {isStreaming ? (
                <div className="min-h-[320px] whitespace-pre-wrap break-words font-mono text-[12px] leading-[21px] text-[#1C1917]">
                  {streamingText || '正在编排提示词…'}
                  <span className="streaming-cursor" aria-hidden="true" />
                </div>
              ) : (
                <textarea
                  rows={14}
                  value={outputText}
                  onChange={(e) => setOutputText(e.target.value)}
                  placeholder="生成后的结构化提示词将呈现在这里，支持直接编辑、续写与 AI 评审…"
                  className="min-h-[320px] w-full resize-y border-0 bg-transparent p-0 font-mono text-[12px] leading-[21px] text-[#1C1917] placeholder:text-[#57534E]/60 focus:outline-none"
                />
              )}
            </EditorialCard>

            {/* Structured AI Review Card */}
            {reviewResult ? (
              <EditorialCard padding="md" className="space-y-3">
                <div className="flex items-center justify-between">
                  <SectionLabel>Pi AI 提示词评审</SectionLabel>
                  {reviewResult.score > 0 ? (
                    <StatusPill
                      tone={
                        reviewResult.score >= 85
                          ? 'ok'
                          : reviewResult.score >= 65
                            ? 'warn'
                            : 'danger'
                      }
                    >
                      评分 <span className="font-mono-tabular">{reviewResult.score}</span> / 100
                    </StatusPill>
                  ) : null}
                </div>

                {reviewResult.summary ? (
                  <p className="text-[13px] leading-[21px] text-[#1C1917]">
                    {reviewResult.summary}
                  </p>
                ) : null}

                {reviewResult.dimensions?.length ? (
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                    {reviewResult.dimensions.map((d) => (
                      <div
                        key={d.name}
                        className="rounded-[4px] border border-[#E5E0D8] bg-[#FAF8F5] px-3 py-2"
                      >
                        <div className="flex items-center justify-between text-[12px]">
                          <span className="text-[#57534E]">{d.name}</span>
                          <span className="font-mono-tabular font-medium text-[#1C1917]">
                            {d.score}
                          </span>
                        </div>
                        {d.comment ? (
                          <p className="mt-1 text-[11px] text-[#57534E]">{d.comment}</p>
                        ) : null}
                      </div>
                    ))}
                  </div>
                ) : null}

                {reviewResult.issues?.length ? (
                  <div className="space-y-1.5 border-t border-[#E5E0D8] pt-3">
                    <div className="text-[12px] font-medium text-[#57534E]">问题清单</div>
                    <ul className="space-y-1 text-[12px] text-[#57534E]">
                      {reviewResult.issues.map((issue, idx) => {
                        const msg = typeof issue === 'string' ? issue : issue.message;
                        const sug = typeof issue === 'string' ? '' : issue.suggestion;
                        return (
                          <li key={idx}>
                            • {msg}
                            {sug ? <span className="text-[#8C3B2B]">（{sug}）</span> : null}
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                ) : null}

                {reviewResult.suggestions?.length ? (
                  <div className="space-y-1.5 border-t border-[#E5E0D8] pt-3">
                    <div className="text-[12px] font-medium text-[#57534E]">优化建议</div>
                    <ul className="space-y-1 text-[12px] text-[#1C1917]">
                      {reviewResult.suggestions.map((s, idx) => (
                        <li key={idx}>· {s}</li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </EditorialCard>
            ) : null}
          </div>
        </div>
      </div>
    </main>
  );
}
