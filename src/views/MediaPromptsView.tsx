import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowRight,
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
  Video,
  X,
  ZoomIn,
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
  deleteMediaGeneration,
  deleteVideoTask,
  getRecentImageTasks,
  getRecentVideoTasks,
  listMediaGenerations,
  piGenerateImage,
  piGenerateVideo,
  piMediaGetConfig,
  piVideoStatus,
  saveImagePromptDraft,
  saveVideoPromptDraft,
  selectImageFile,
} from '../lib/tauri';
import type {
  MediaConfig,
  MediaGenerationRecord,
  MediaReviewResult,
  MediaTaskSummary,
  PiMessage,
  ThinkingLevel,
  VideoJobStatus,
  WorkflowTab,
} from '../types/cineforge';

type PromptMode = 'image' | 'video';

export interface MediaPromptsViewProps {
  activeProjectId: string | null;
  activeTaskId?: string | null;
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

interface ParsedPromptSection {
  id: string;
  title: string;
  prompt: string;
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

function parsePromptSections(raw: string): ParsedPromptSection[] {
  const text = raw.trim();
  if (!text) return [];
  const blocks = text
    .split(/\n(?=(?:#{1,3}\s+|(?:\*\*)?(?:镜头|分镜|Prompt|提示词|画面|组)\s*[\d一二三四五六七八九十]+|\d+[.、]\s+))/i)
    .map((b) => b.trim())
    .filter((b) => b.length > 20);

  if (blocks.length <= 1) {
    return [{ id: 'section-0', title: '完整提示词', prompt: text }];
  }

  return blocks.slice(0, 8).map((block, idx) => {
    const firstLine = block.split('\n')[0].replace(/^[#*\s]+/, '').replace(/[*]+$/, '').trim();
    const title = firstLine.slice(0, 36) || `提示词组 ${idx + 1}`;
    return {
      id: `section-${idx}`,
      title,
      prompt: block,
    };
  });
}

function videoStatusLabel(status?: string | null): string {
  switch (status) {
    case 'queued':
      return '排队中';
    case 'running':
      return '渲染中';
    case 'completed':
      return '已完成';
    case 'failed':
      return '失败';
    default:
      return status || '未知';
  }
}

export function MediaPromptsView({
  activeProjectId,
  activeTaskId,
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

  // Real media generation state
  const [mediaConfig, setMediaConfig] = useState<MediaConfig | null>(null);
  const [generations, setGenerations] = useState<MediaGenerationRecord[]>([]);
  const [genLoadingKey, setGenLoadingKey] = useState<string | null>(null);
  const [videoJobs, setVideoJobs] = useState<Record<string, VideoJobStatus>>({});
  const [sectionResults, setSectionResults] = useState<Record<string, MediaGenerationRecord>>({});
  const [lightboxImage, setLightboxImage] = useState<{ src: string; caption: string } | null>(null);

  const handleRef = useRef<StreamPiHandle | null>(null);
  const pollTimersRef = useRef<Record<string, number>>({});

  const loadHistory = useCallback(async () => {
    const [imgs, vids] = await Promise.all([
      getRecentImageTasks().catch(() => []),
      getRecentVideoTasks().catch(() => []),
    ]);
    setImageHistory(imgs);
    setVideoHistory(vids);
  }, []);

  const loadMediaData = useCallback(async () => {
    const [cfg, gens] = await Promise.all([
      piMediaGetConfig().catch(() => null),
      listMediaGenerations(undefined, activeTaskId ?? undefined).catch(() => []),
    ]);
    setMediaConfig(cfg);
    setGenerations(gens);
  }, [activeTaskId]);

  useEffect(() => {
    void loadHistory();
    void loadMediaData();
  }, [loadHistory, loadMediaData]);

  // Listen to global Esc to close lightbox
  useEffect(() => {
    const onEsc = () => setLightboxImage(null);
    window.addEventListener('cineforge:escape', onEsc);
    return () => window.removeEventListener('cineforge:escape', onEsc);
  }, []);

  // Cleanup streams and video polling timers on unmount
  useEffect(() => {
    const timers = pollTimersRef.current;
    return () => {
      void handleRef.current?.abort();
      Object.values(timers).forEach((t) => window.clearInterval(t));
    };
  }, []);

  const startPollingVideoJob = useCallback(
    (jobId: string, sectionId?: string) => {
      if (pollTimersRef.current[jobId]) {
        window.clearInterval(pollTimersRef.current[jobId]);
      }

      const pollOnce = async () => {
        try {
          const status = await piVideoStatus(jobId);
          setVideoJobs((prev) => ({ ...prev, [sectionId ?? jobId]: status }));
          if (status.status === 'completed' || status.status === 'failed') {
            window.clearInterval(pollTimersRef.current[jobId]);
            delete pollTimersRef.current[jobId];
            await loadMediaData();
            if (status.status === 'completed') {
              onToast('视频片段生成完成', 'ok');
            } else {
              onToast(
                `视频生成失败：${status.errorMessage || status.error || '未知错误'}`,
                'error'
              );
            }
          }
        } catch (err) {
          window.clearInterval(pollTimersRef.current[jobId]);
          delete pollTimersRef.current[jobId];
          onToast(`查询视频状态失败：${err instanceof Error ? err.message : String(err)}`, 'error');
        }
      };

      pollTimersRef.current[jobId] = window.setInterval(() => {
        void pollOnce();
      }, 3000);
    },
    [loadMediaData, onToast]
  );

  // Resume polling any queued/running video jobs from persisted history
  useEffect(() => {
    for (const rec of generations) {
      if (
        rec.kind === 'video' &&
        rec.jobId &&
        (rec.status === 'queued' || rec.status === 'running') &&
        !pollTimersRef.current[rec.jobId]
      ) {
        startPollingVideoJob(rec.jobId);
      }
    }
  }, [generations, startPollingVideoJob]);

  const parsedSections = useMemo(() => parsePromptSections(outputText), [outputText]);

  const handleGenerateImage = async (sectionKey: string, promptText: string) => {
    const cleanPrompt = promptText.trim();
    if (!cleanPrompt) {
      onToast('请先生成或输入提示词内容', 'warn');
      return;
    }
    setGenLoadingKey(`img:${sectionKey}`);
    try {
      const rec = await piGenerateImage({
        prompt: cleanPrompt,
        style: stylePreset,
        model: mediaConfig?.imageModel || undefined,
        provider: mediaConfig?.imageProvider || undefined,
        taskId: activeTaskId ?? undefined,
      });
      setSectionResults((prev) => ({ ...prev, [sectionKey]: rec }));
      await loadMediaData();
      onToast('分镜图已生成并保存至本地', 'ok');
    } catch (err) {
      onToast(`生图失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      setGenLoadingKey(null);
    }
  };

  const handleGenerateVideo = async (sectionKey: string, promptText: string) => {
    const cleanPrompt = promptText.trim();
    if (!cleanPrompt) {
      onToast('请先生成或输入动态提示词', 'warn');
      return;
    }
    setGenLoadingKey(`vid:${sectionKey}`);
    try {
      const job = await piGenerateVideo({
        prompt: cleanPrompt,
        durationSec: 5,
        imageBase64: refImage?.base64 || undefined,
        model: mediaConfig?.videoModel || undefined,
        provider: mediaConfig?.videoProvider || undefined,
        taskId: activeTaskId ?? undefined,
      });
      setVideoJobs((prev) => ({ ...prev, [sectionKey]: job }));
      await loadMediaData();
      if (job.jobId && (job.status === 'queued' || job.status === 'running')) {
        startPollingVideoJob(job.jobId, sectionKey);
        onToast('视频任务已提交，每 3 秒自动刷新进度', 'info');
      } else if (job.status === 'completed') {
        onToast('视频片段已生成', 'ok');
      }
    } catch (err) {
      onToast(`生视频失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      setGenLoadingKey(null);
    }
  };

  const handleDeleteGeneration = async (id: string) => {
    try {
      await deleteMediaGeneration(id);
      setSectionResults((prev) => {
        const next = { ...prev };
        for (const [k, v] of Object.entries(next)) {
          if (v.id === id) delete next[k];
        }
        return next;
      });
      await loadMediaData();
      onToast('已删除生成记录', 'info');
    } catch (err) {
      onToast(`删除失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    }
  };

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
        ? '你是资深影视概念美术与图像提示词总监。请生成可直接用于 Midjourney / Flux / GPT Image 的结构化分镜图像提示词，包含中文画面说明、英文核心 Prompt、Negative Prompt、景别构图、光线色温与画幅比例。'
        : '你是电影摄影指导与视频动态提示词总监。请生成可直接用于 Runway / Sora / Seedance 的动态分镜提示词，明确起始帧、主体运动轨迹、摄影机运动、速度节奏、光线变化与环境声设计。';

    const promptBody = isContinue
      ? `请紧接以下提示词方案继续补充后续镜头，不要重复已有段落：\n\n${outputText.slice(-2400)}`
      : [
          `视觉基调：${stylePreset}`,
          focusGoal ? `重点要求：${focusGoal}` : '',
          `【剧本 / 镜头描述】\n${sourceText}`,
          mode === 'image'
            ? '请输出 3–5 组高质量静态分镜图像提示词（每组以「### 镜头 N：标题」开头，含中文意图、英文 Prompt、光影与比例）。'
            : '请输出 3–5 组连贯的动态视频提示词（每组以「### 镜头 N：标题」开头，含时长、运镜指令、主体动作、英文 Prompt 与声音提示）。',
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
  const mediaConfigured =
    mode === 'image'
      ? Boolean(mediaConfig?.hasImageKey || mediaConfig?.imageEndpoint)
      : Boolean(mediaConfig?.hasVideoKey || mediaConfig?.videoEndpoint);

  return (
    <main className="flex-1 overflow-y-auto bg-paper px-6 py-8 lg:px-10">
      <div className="mx-auto max-w-[1040px] space-y-6">
        {/* Header */}
        <header className="flex flex-wrap items-end justify-between gap-4 border-b border-paper-border pb-5">
          <div>
            <span className="text-[12px] font-medium tracking-[0.06em] text-accent">
              MEDIA PROMPTS &amp; STUDIO
            </span>
            <h1 className="script-heading mt-1">图/视提示词与生成工坊</h1>
            <p className="mt-1 text-[13px] text-ink-muted">
              生成结构化提示词并支持直接出图、出片，所有生成产物自动保存在本地画廊。
            </p>
          </div>

          <div className="inline-flex rounded-[6px] border border-paper-border bg-paper-muted p-1">
            <button
              type="button"
              onClick={() => setMode('image')}
              className={`inline-flex h-8 items-center gap-1.5 rounded-[4px] px-3 text-[13px] cursor-pointer ${
                mode === 'image'
                  ? 'border border-paper-border bg-surface font-medium text-ink shadow-[0_1px_2px_rgba(0,0,0,0.06)]'
                  : 'border border-transparent text-ink-muted hover:text-ink'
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
                  ? 'border border-paper-border bg-surface font-medium text-ink shadow-[0_1px_2px_rgba(0,0,0,0.06)]'
                  : 'border border-transparent text-ink-muted hover:text-ink'
              }`}
            >
              <Film className="h-3.5 w-3.5" />
              视频动态提示词
            </button>
          </div>
        </header>

        {/* Inline notice if image/video API is unconfigured */}
        {mediaConfig && !mediaConfigured ? (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-[6px] border border-warn/40 bg-warn-soft/40 px-4 py-2.5 text-[12px] text-ink">
            <div className="flex items-center gap-2">
              <AlertCircle className="h-3.5 w-3.5 shrink-0 text-warn" />
              <span>
                尚未配置{mode === 'image' ? '生图' : '生视频'} API 服务，提示词编写仍可正常使用；如需真实出图 / 出片，请先完成配置。
              </span>
            </div>
            <button
              type="button"
              onClick={() => onNavigateTab('models')}
              className="inline-flex shrink-0 items-center gap-1 font-medium text-accent hover:underline cursor-pointer"
            >
              前往生图 / 生视频配置
              <ArrowRight className="h-3 w-3" />
            </button>
          </div>
        ) : null}

        <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
          {/* Input Column */}
          <div className="space-y-4 lg:col-span-5">
            <EditorialCard padding="md" className="space-y-4">
              <div>
                <label className="mb-1.5 block text-[12px] font-medium text-ink-muted">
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
                  className="w-full resize-y rounded-[4px] border border-paper-border bg-paper px-3 py-2.5 text-[13px] leading-[21px] text-ink focus:border-accent"
                />
              </div>

              <div>
                <label className="mb-1.5 block text-[12px] font-medium text-ink-muted">
                  视觉风格 / 影调参考
                </label>
                <input
                  type="text"
                  value={stylePreset}
                  onChange={(e) => setStylePreset(e.target.value)}
                  className="h-9 w-full rounded-[4px] border border-paper-border bg-paper px-3 text-[13px] text-ink focus:border-accent"
                />
              </div>

              <div>
                <label className="mb-1.5 block text-[12px] font-medium text-ink-muted">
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
                  className="h-9 w-full rounded-[4px] border border-paper-border bg-paper px-3 text-[13px] text-ink focus:border-accent"
                />
              </div>

              {/* Reference Image Attachment */}
              <div className="space-y-2 border-t border-paper-border pt-3">
                <div className="flex items-center justify-between">
                  <span className="text-[12px] font-medium text-ink-muted">参考图像</span>
                  <button
                    type="button"
                    onClick={() => void handlePickImage()}
                    className="inline-flex items-center gap-1 text-[12px] text-accent hover:underline cursor-pointer"
                  >
                    <Paperclip className="h-3 w-3" />
                    选择图片
                  </button>
                </div>
                {refImage ? (
                  <div className="flex items-center gap-3 rounded-[4px] border border-paper-border bg-paper p-2">
                    <img
                      src={`data:${refImage.mimeType};base64,${refImage.base64}`}
                      alt="参考图像"
                      className="h-12 w-12 rounded-[3px] border border-paper-border object-cover"
                    />
                    <span className="min-w-0 flex-1 truncate text-[12px] text-ink-muted">
                      {refImage.filePath.split(/[\\/]/).pop()}
                    </span>
                    <button
                      type="button"
                      onClick={() => setRefImage(null)}
                      className="rounded p-1 text-ink-muted hover:bg-paper-muted cursor-pointer"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ) : (
                  <p className="text-[12px] text-ink-muted/80">
                    可选附加风格参考帧，多模态模型将参考其影调与构图（生视频时亦可作首帧参考）。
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
                <p className="text-[12px] text-ink-muted">暂无历史记录。</p>
              ) : (
                <div className="divide-y divide-paper-border">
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
                        <div className="truncate text-[12px] font-medium text-ink">
                          {(mode === 'image' ? item.sourceScript : item.scriptBeats)?.slice(
                            0,
                            28
                          ) || item.projectName || '未命名草稿'}
                        </div>
                        <div className="font-mono-tabular text-[11px] text-ink-muted">
                          {(item.updatedAt || '').replace('T', ' ').slice(0, 16)}
                        </div>
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleDeleteHistory(item.taskId)}
                        className="rounded p-1 text-ink-muted hover:text-danger cursor-pointer"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </EditorialCard>
          </div>

          {/* Output, Sections & Review Column */}
          <div className="space-y-4 lg:col-span-7">
            <EditorialCard padding="md" className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-paper-border pb-3">
                <SectionLabel>
                  {mode === 'image' ? '图像提示词结果' : '视频提示词结果'}
                </SectionLabel>
                <div className="flex flex-wrap items-center gap-2">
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
                            <Check className="h-3.5 w-3.5 text-ok" />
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
                <div className="min-h-[260px] whitespace-pre-wrap break-words font-mono text-[12px] leading-[21px] text-ink">
                  {streamingText || '正在编排提示词…'}
                  <span className="streaming-cursor" aria-hidden="true" />
                </div>
              ) : (
                <textarea
                  rows={12}
                  value={outputText}
                  onChange={(e) => setOutputText(e.target.value)}
                  placeholder="生成后的结构化提示词将呈现在这里，支持直接编辑、续写、评审与一键出图/出片…"
                  className="min-h-[260px] w-full resize-y border-0 bg-transparent p-0 font-mono text-[12px] leading-[21px] text-ink placeholder:text-ink-muted/60 focus:outline-none"
                />
              )}
            </EditorialCard>

            {/* Per-section Real Generation Actions */}
            {parsedSections.length > 0 && !isStreaming ? (
              <section className="space-y-3">
                <SectionLabel>分段出图 / 出片工作台</SectionLabel>
                <div className="space-y-3">
                  {parsedSections.map((sec) => {
                    const imgResult = sectionResults[sec.id];
                    const vidJob = videoJobs[sec.id];
                    const isGenImg = genLoadingKey === `img:${sec.id}`;
                    const isGenVid = genLoadingKey === `vid:${sec.id}`;

                    return (
                      <EditorialCard key={sec.id} padding="sm" className="space-y-3">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <h4 className="truncate font-display text-[14px] font-semibold text-ink">
                            {sec.title}
                          </h4>
                          <div className="flex flex-wrap items-center gap-2">
                            <EditorialButton
                              variant="secondary"
                              size="sm"
                              loading={isGenImg}
                              disabled={Boolean(genLoadingKey && !isGenImg)}
                              icon={<ImageIcon className="h-3.5 w-3.5" />}
                              onClick={() => void handleGenerateImage(sec.id, sec.prompt)}
                            >
                              生成分镜图
                            </EditorialButton>
                            <EditorialButton
                              variant="primary"
                              size="sm"
                              loading={isGenVid}
                              disabled={Boolean(genLoadingKey && !isGenVid)}
                              icon={<Video className="h-3.5 w-3.5" />}
                              onClick={() => void handleGenerateVideo(sec.id, sec.prompt)}
                            >
                              生成视频片段
                            </EditorialButton>
                          </div>
                        </div>

                        {imgResult?.dataUrl ? (
                          <div className="relative inline-block overflow-hidden rounded-[6px] border border-paper-border bg-paper">
                            <img
                              src={imgResult.dataUrl}
                              alt={sec.title}
                              onClick={() =>
                                setLightboxImage({
                                  src: imgResult.dataUrl!,
                                  caption: sec.title,
                                })
                              }
                              className="max-h-[260px] w-auto cursor-zoom-in object-contain"
                            />
                            <div className="absolute top-2 right-2 flex items-center gap-1">
                              <button
                                type="button"
                                title="放大预览"
                                onClick={() =>
                                  setLightboxImage({
                                    src: imgResult.dataUrl!,
                                    caption: sec.title,
                                  })
                                }
                                className="rounded bg-black/60 p-1.5 text-white hover:bg-black/80 cursor-pointer"
                              >
                                <ZoomIn className="h-3.5 w-3.5" />
                              </button>
                              <button
                                type="button"
                                title="删除生成图"
                                onClick={() => void handleDeleteGeneration(imgResult.id)}
                                className="rounded bg-black/60 p-1.5 text-white hover:bg-danger cursor-pointer"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          </div>
                        ) : null}

                        {vidJob ? (
                          <div className="space-y-2 rounded-[4px] border border-paper-border bg-paper p-3">
                            <div className="flex items-center justify-between gap-2 text-[12px]">
                              <span className="font-mono-tabular text-ink-muted">
                                任务 ID：{vidJob.jobId}
                              </span>
                              <StatusPill
                                tone={
                                  vidJob.status === 'completed'
                                    ? 'ok'
                                    : vidJob.status === 'failed'
                                      ? 'danger'
                                      : 'accent'
                                }
                                dot
                              >
                                {videoStatusLabel(vidJob.status)}
                              </StatusPill>
                            </div>
                            {vidJob.status === 'completed' &&
                            (vidJob.dataUrl || vidJob.videoUrl) ? (
                              <video
                                controls
                                src={vidJob.dataUrl || vidJob.videoUrl || undefined}
                                className="max-h-[280px] w-full rounded-[4px] border border-paper-border bg-black"
                              />
                            ) : null}
                            {vidJob.status === 'failed' &&
                            (vidJob.errorMessage || vidJob.error) ? (
                              <p className="text-[12px] text-danger">
                                {vidJob.errorMessage || vidJob.error}
                              </p>
                            ) : null}
                          </div>
                        ) : null}
                      </EditorialCard>
                    );
                  })}
                </div>
              </section>
            ) : null}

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
                  <p className="text-[13px] leading-[21px] text-ink">
                    {reviewResult.summary}
                  </p>
                ) : null}

                {reviewResult.dimensions?.length ? (
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                    {reviewResult.dimensions.map((d) => (
                      <div
                        key={d.name}
                        className="rounded-[4px] border border-paper-border bg-paper px-3 py-2"
                      >
                        <div className="flex items-center justify-between text-[12px]">
                          <span className="text-ink-muted">{d.name}</span>
                          <span className="font-mono-tabular font-medium text-ink">
                            {d.score}
                          </span>
                        </div>
                        {d.comment ? (
                          <p className="mt-1 text-[11px] text-ink-muted">{d.comment}</p>
                        ) : null}
                      </div>
                    ))}
                  </div>
                ) : null}

                {reviewResult.issues?.length ? (
                  <div className="space-y-1.5 border-t border-paper-border pt-3">
                    <div className="text-[12px] font-medium text-ink-muted">问题清单</div>
                    <ul className="space-y-1 text-[12px] text-ink-muted">
                      {reviewResult.issues.map((issue, idx) => {
                        const msg = typeof issue === 'string' ? issue : issue.message;
                        const sug = typeof issue === 'string' ? '' : issue.suggestion;
                        return (
                          <li key={idx}>
                            • {msg}
                            {sug ? <span className="text-accent">（{sug}）</span> : null}
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                ) : null}

                {reviewResult.suggestions?.length ? (
                  <div className="space-y-1.5 border-t border-paper-border pt-3">
                    <div className="text-[12px] font-medium text-ink-muted">优化建议</div>
                    <ul className="space-y-1 text-[12px] text-ink">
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

        {/* Saved Media Generations Gallery */}
        <section className="space-y-3 border-t border-paper-border pt-6">
          <div className="flex items-center justify-between">
            <SectionLabel>本地媒体生成画廊</SectionLabel>
            <span className="font-mono-tabular text-[12px] text-ink-muted">
              共 {generations.length} 条记录
            </span>
          </div>

          {generations.length === 0 ? (
            <EditorialCard padding="md" className="text-center">
              <p className="text-[13px] text-ink-muted">
                尚未生成图像或视频片段。在上方提示词分段卡片点击「生成分镜图」或「生成视频片段」后，产物将归档至此。
              </p>
            </EditorialCard>
          ) : (
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {generations.map((item) => (
                <EditorialCard key={item.id} padding="none" className="overflow-hidden">
                  <div className="relative aspect-video bg-paper-muted flex items-center justify-center">
                    {item.kind === 'image' && item.dataUrl ? (
                      <img
                        src={item.dataUrl}
                        alt={item.prompt.slice(0, 40)}
                        onClick={() =>
                          setLightboxImage({
                            src: item.dataUrl!,
                            caption: item.prompt.slice(0, 80),
                          })
                        }
                        className="h-full w-full cursor-zoom-in object-cover"
                      />
                    ) : item.kind === 'video' &&
                      item.status === 'completed' &&
                      (item.dataUrl || item.videoUrl) ? (
                      <video
                        controls
                        src={item.dataUrl || item.videoUrl || undefined}
                        className="h-full w-full object-cover bg-black"
                      />
                    ) : (
                      <div className="px-4 text-center text-[12px] text-ink-muted">
                        {item.kind === 'video' ? (
                          <Film className="mx-auto mb-1 h-5 w-5" />
                        ) : (
                          <ImageIcon className="mx-auto mb-1 h-5 w-5" />
                        )}
                        {videoStatusLabel(item.status)}
                      </div>
                    )}

                    <button
                      type="button"
                      title="删除"
                      onClick={() => void handleDeleteGeneration(item.id)}
                      className="absolute top-2 right-2 rounded bg-black/60 p-1.5 text-white hover:bg-danger cursor-pointer"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                  <div className="space-y-1.5 p-3">
                    <div className="flex items-center justify-between gap-2">
                      <StatusPill
                        tone={
                          item.status === 'completed'
                            ? 'ok'
                            : item.status === 'failed'
                              ? 'danger'
                              : 'accent'
                        }
                      >
                        {item.kind === 'video' ? '视频' : '图像'} · {videoStatusLabel(item.status)}
                      </StatusPill>
                      <span className="font-mono-tabular text-[11px] text-ink-muted">
                        {item.createdAt.replace('T', ' ').slice(0, 16)}
                      </span>
                    </div>
                    <p className="line-clamp-2 text-[12px] text-ink">{item.prompt}</p>
                    {item.model ? (
                      <div className="font-mono text-[11px] text-ink-muted">
                        {item.provider ? `${item.provider} · ` : ''}
                        {item.model}
                      </div>
                    ) : null}
                  </div>
                </EditorialCard>
              ))}
            </div>
          )}
        </section>
      </div>

      {/* Lightbox Modal */}
      {lightboxImage ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="预览生成图片"
          onClick={() => setLightboxImage(null)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-6"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="relative max-h-[90vh] max-w-[90vw] space-y-2 rounded-[6px] border border-paper-border bg-surface p-3"
          >
            <button
              type="button"
              onClick={() => setLightboxImage(null)}
              className="absolute top-2 right-2 rounded-full bg-black/60 p-1.5 text-white hover:bg-black/80 cursor-pointer"
            >
              <X className="h-4 w-4" />
            </button>
            <img
              src={lightboxImage.src}
              alt={lightboxImage.caption}
              className="max-h-[80vh] w-auto rounded-[4px] object-contain"
            />
            {lightboxImage.caption ? (
              <p className="max-w-[720px] truncate text-[12px] text-ink-muted">
                {lightboxImage.caption}
              </p>
            ) : null}
          </div>
        </div>
      ) : null}
    </main>
  );
}
