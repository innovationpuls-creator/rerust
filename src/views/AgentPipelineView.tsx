import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  FolderPlus,
  Play,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  Sparkles,
  Square,
  Workflow,
} from 'lucide-react';
import {
  EditorialButton,
  EditorialCard,
  SectionLabel,
  StatusPill,
  ThinkingDisclosure,
  type StatusPillTone,
} from '../components/EditorialPrimitives';
import { formatCost, formatTokens } from '../lib/pi';
import {
  importProjectArchive,
  isTauri,
  listen,
  piAgentAbort,
  piAgentApprove,
  piAgentRun,
} from '../lib/tauri';
import type {
  AgentEvent,
  AgentRunArtifacts,
  AgentStageId,
  ImportedArchiveResult,
  PiUsage,
  ThinkingLevel,
  WorkflowTab,
} from '../types/cineforge';

export interface AgentPipelineViewProps {
  activeProvider: string | null;
  activeModel: string | null;
  thinkingLevel: ThinkingLevel;
  providerConnected: boolean;
  onNavigateTab: (tab: WorkflowTab) => void;
  onCommitArchive: (
    result: ImportedArchiveResult,
    targetTab?: WorkflowTab
  ) => Promise<void>;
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

type StageUiStatus =
  | 'pending'
  | 'running'
  | 'reworking'
  | 'awaiting_approval'
  | 'done'
  | 'aborted'
  | 'error';

interface StageDef {
  id: AgentStageId;
  code: string;
  label: string;
  subtitle: string;
}

interface ReworkEntry {
  id: string;
  stage: AgentStageId;
  attempt: number;
  score: number;
  threshold: number;
  feedback: string;
  ts: string;
}

interface PendingApproval {
  stage: AgentStageId;
  attempt: number;
  output: unknown;
  review?: Record<string, unknown> | null;
}

const STAGE_DEFS: StageDef[] = [
  { id: 'script', code: '01', label: '剧本生成', subtitle: '撰写完整电影感初稿' },
  { id: 'review', code: '02', label: '质量评审 / 自动返工', subtitle: '评分低于阈值自动回炉' },
  { id: 'assets', code: '03', label: '视觉资产', subtitle: '角色 / 场景 / 关键道具' },
  { id: 'storyboard', code: '04', label: 'Seedance 分镜', subtitle: '镜头单元与节奏切分' },
  { id: 'media_prompts', code: '05', label: '图 / 视提示词', subtitle: '关键帧与动态提示词' },
];

const QUICK_FILL_DRAMA = {
  title: '末班地铁的失物招领',
  duration: '8分钟',
  concept:
    '深夜十一点四十，即将退休的地铁失物招领处值班员陈叔，在最后一天收到一只没有贴签的旧铁皮饭盒，里面夹着一张二十年前尚未寄出的车票与半截口琴。一名急匆匆赶来寻找蓝色双肩包的年轻女插画师，却在无意间认出了饭盒底部的刻字。两个陌生人在末班车进站前的最后十二分钟里，围绕“是否要拆开那封压在饭盒夹层里的信”展开一段克制而温热的对话。',
};

function initialStageStatuses(): Record<AgentStageId, StageUiStatus> {
  return {
    script: 'pending',
    review: 'pending',
    assets: 'pending',
    storyboard: 'pending',
    media_prompts: 'pending',
  };
}

function stageLabel(id: AgentStageId): string {
  return STAGE_DEFS.find((s) => s.id === id)?.label ?? id;
}

function statusPillMeta(status: StageUiStatus): { label: string; tone: StatusPillTone } {
  switch (status) {
    case 'running':
      return { label: '生成中', tone: 'accent' };
    case 'reworking':
      return { label: '自动返工', tone: 'warn' };
    case 'awaiting_approval':
      return { label: '待确认', tone: 'info' };
    case 'done':
      return { label: '已完成', tone: 'ok' };
    case 'aborted':
      return { label: '已中断', tone: 'neutral' };
    case 'error':
      return { label: '失败', tone: 'danger' };
    default:
      return { label: '待执行', tone: 'neutral' };
  }
}

function formatStageOutput(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function makeArchiveFromArtifacts(params: {
  title: string;
  concept: string;
  duration: string;
  artifacts: AgentRunArtifacts;
}): Record<string, unknown> {
  const now = new Date().toISOString();
  const title = params.title.trim() || '制片 Agent 项目';
  const scriptBody =
    typeof params.artifacts.script === 'string'
      ? params.artifacts.script
      : formatStageOutput(params.artifacts.script);

  const reviewObj =
    params.artifacts.review && typeof params.artifacts.review === 'object'
      ? (params.artifacts.review as Record<string, unknown>)
      : null;

  // Normalize assets into asset_records format expected by import_project_archive
  const assetRecords: Array<{ assetType: string; assetDataJson: string }> = [];
  if (params.artifacts.assets && typeof params.artifacts.assets === 'object' && !Array.isArray(params.artifacts.assets)) {
    const assetsObj = params.artifacts.assets as Record<string, unknown>;
    if (assetsObj.characters) {
      assetRecords.push({
        assetType: 'character',
        assetDataJson: JSON.stringify(assetsObj.characters),
      });
    }
    if (assetsObj.scenes) {
      assetRecords.push({
        assetType: 'scene',
        assetDataJson: JSON.stringify(assetsObj.scenes),
      });
    }
    if (assetsObj.props) {
      assetRecords.push({
        assetType: 'prop',
        assetDataJson: JSON.stringify(assetsObj.props),
      });
    }
  } else if (params.artifacts.assets) {
    assetRecords.push({
      assetType: 'character',
      assetDataJson: JSON.stringify(params.artifacts.assets),
    });
  }

  // Normalize storyboard into seedanceUnits
  let seedanceUnits: Array<Record<string, unknown>> = [];
  let rawBoard: unknown = params.artifacts.storyboard;
  if (typeof rawBoard === 'string') {
    try {
      rawBoard = JSON.parse(rawBoard) as unknown;
    } catch {
      rawBoard = [{ title: '完整分镜稿', copyArea: rawBoard, durationSec: 10, subShotCount: 3 }];
    }
  }
  const unitsList = Array.isArray(rawBoard)
    ? rawBoard
    : rawBoard && typeof rawBoard === 'object' && Array.isArray((rawBoard as Record<string, unknown>).units)
      ? ((rawBoard as Record<string, unknown>).units as unknown[])
      : [];

  seedanceUnits = unitsList.map((u, idx) => {
    const obj = (u && typeof u === 'object' ? u : {}) as Record<string, unknown>;
    return {
      unitIndex: typeof obj.unitIndex === 'number' ? obj.unitIndex : idx,
      durationSec: Number(obj.durationSec) || 10,
      sceneType: String(obj.sceneType || obj.title || `分镜单元 ${idx + 1}`),
      subShotCount: Number(obj.subShotCount) || 3,
      copyArea: String(obj.copyArea || obj.prompt || formatStageOutput(u)),
      noteAreaJson:
        typeof obj.noteArea === 'string'
          ? obj.noteArea
          : JSON.stringify(obj.noteArea ?? obj.notes ?? ''),
      status: 'completed',
      retryCount: 0,
    };
  });

  const totalSec = seedanceUnits.reduce(
    (sum, u) => sum + (Number(u.durationSec) || 0),
    0
  );

  return {
    version: '3.1.0',
    exportedAt: now,
    project: {
      name: title,
      moduleType: 'script',
      status: 'active',
    },
    scriptTask: {
      mode: 'agentic',
      inputSummary: params.concept || title,
      duration: params.duration || '8分钟',
      stage: 'finalized',
      reviewScore: typeof reviewObj?.score === 'number' ? reviewObj.score : null,
      reviewStatus: reviewObj ? 'reviewed' : null,
    },
    scriptOutputs: [
      {
        stage: 'final',
        scriptBody,
        reviewJson: reviewObj ? JSON.stringify(reviewObj) : null,
      },
    ],
    assets: assetRecords,
    seedanceAnalysis:
      seedanceUnits.length > 0
        ? {
            structureType: 'Agent 自动拆解',
            totalSec,
            totalUnits: seedanceUnits.length,
            unitsPlanJson: JSON.stringify(seedanceUnits),
          }
        : null,
    seedanceUnits,
    promptOutput: params.artifacts.mediaPrompts
      ? {
          outputJson:
            typeof params.artifacts.mediaPrompts === 'string'
              ? params.artifacts.mediaPrompts
              : JSON.stringify(params.artifacts.mediaPrompts),
        }
      : null,
    mediaGenerations: [],
  };
}

export function AgentPipelineView({
  activeProvider,
  activeModel,
  thinkingLevel,
  providerConnected,
  onNavigateTab,
  onCommitArchive,
  onStreamStateChange,
  onRefreshUsage,
  onToast,
}: AgentPipelineViewProps) {
  const [title, setTitle] = useState('');
  const [concept, setConcept] = useState('');
  const [duration, setDuration] = useState('8分钟');
  const [reviewThreshold, setReviewThreshold] = useState(85);
  const [maxReworkRounds, setMaxReworkRounds] = useState(2);
  const [pauseForApproval, setPauseForApproval] = useState(true);

  const [isRunning, setIsRunning] = useState(false);
  const [runId, setRunId] = useState<string | null>(null);
  const [activeStage, setActiveStage] = useState<AgentStageId | null>(null);
  const [selectedStage, setSelectedStage] = useState<AgentStageId>('script');
  const [stageStatuses, setStageStatuses] = useState<Record<AgentStageId, StageUiStatus>>(
    initialStageStatuses
  );
  const [stageAttempts, setStageAttempts] = useState<Record<AgentStageId, number>>({
    script: 0,
    review: 0,
    assets: 0,
    storyboard: 0,
    media_prompts: 0,
  });
  const [stageTexts, setStageTexts] = useState<Record<AgentStageId, string>>({
    script: '',
    review: '',
    assets: '',
    storyboard: '',
    media_prompts: '',
  });
  const [stageThinking, setStageThinking] = useState<Record<AgentStageId, string>>({
    script: '',
    review: '',
    assets: '',
    storyboard: '',
    media_prompts: '',
  });
  const [reworkLog, setReworkLog] = useState<ReworkEntry[]>([]);
  const [pendingApproval, setPendingApproval] = useState<PendingApproval | null>(null);
  const [approvalFeedback, setApprovalFeedback] = useState('');
  const [submittingApproval, setSubmittingApproval] = useState(false);
  const [artifacts, setArtifacts] = useState<AgentRunArtifacts | null>(null);
  const [totalUsage, setTotalUsage] = useState<PiUsage | null>(null);
  const [runError, setRunError] = useState<string | null>(null);
  const [runOutcome, setRunOutcome] = useState<'idle' | 'done' | 'aborted' | 'error'>('idle');
  const [importing, setImporting] = useState(false);

  const activeRunIdRef = useRef<string | null>(null);
  const startTsRef = useRef<number>(0);

  // Subscribe to Tauri event "pi:agent-event"
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    let disposed = false;

    void listen<AgentEvent>('pi:agent-event', (evt) => {
      if (disposed || !evt) return;
      if (
        activeRunIdRef.current &&
        evt.runId &&
        evt.runId !== activeRunIdRef.current &&
        evt.type !== 'run_start'
      ) {
        return;
      }

      switch (evt.type) {
        case 'run_start': {
          activeRunIdRef.current = evt.runId;
          setRunId(evt.runId);
          setRunError(null);
          setRunOutcome('idle');
          break;
        }
        case 'stage_start': {
          setActiveStage(evt.stage);
          setSelectedStage(evt.stage);
          setPendingApproval(null);
          setStageStatuses((prev) => ({ ...prev, [evt.stage]: 'running' }));
          setStageAttempts((prev) => ({ ...prev, [evt.stage]: evt.attempt }));
          setStageTexts((prev) => ({ ...prev, [evt.stage]: '' }));
          setStageThinking((prev) => ({ ...prev, [evt.stage]: '' }));
          break;
        }
        case 'thinking_delta': {
          setStageThinking((prev) => {
            const next = `${prev[evt.stage] ?? ''}${evt.delta}`;
            onStreamStateChange({
              isStreaming: true,
              thinking: next,
              durationSec: (Date.now() - startTsRef.current) / 1000,
            });
            return { ...prev, [evt.stage]: next };
          });
          break;
        }
        case 'text_delta': {
          setStageTexts((prev) => ({
            ...prev,
            [evt.stage]: `${prev[evt.stage] ?? ''}${evt.delta}`,
          }));
          break;
        }
        case 'stage_rework': {
          setStageStatuses((prev) => ({ ...prev, [evt.stage]: 'reworking' }));
          setReworkLog((prev) => [
            {
              id: `${evt.stage}-${evt.attempt}-${Date.now()}`,
              stage: evt.stage,
              attempt: evt.attempt,
              score: evt.score,
              threshold: evt.threshold,
              feedback: evt.feedback,
              ts: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
            },
            ...prev,
          ]);
          break;
        }
        case 'stage_awaiting_approval': {
          setActiveStage(evt.stage);
          setSelectedStage(evt.stage);
          setStageStatuses((prev) => ({ ...prev, [evt.stage]: 'awaiting_approval' }));
          setPendingApproval({
            stage: evt.stage,
            attempt: evt.attempt,
            output: evt.output,
            review: (evt.review as Record<string, unknown> | null | undefined) ?? null,
          });
          const formatted = formatStageOutput(evt.output);
          if (formatted) {
            setStageTexts((prev) => ({ ...prev, [evt.stage]: formatted }));
          }
          onToast(`阶段「${stageLabel(evt.stage)}」等待人工确认`, 'info');
          break;
        }
        case 'stage_done': {
          setStageStatuses((prev) => ({ ...prev, [evt.stage]: 'done' }));
          setPendingApproval((prev) => (prev?.stage === evt.stage ? null : prev));
          const formatted = formatStageOutput(evt.output);
          if (formatted) {
            setStageTexts((prev) => ({ ...prev, [evt.stage]: formatted }));
          }
          break;
        }
        case 'run_done': {
          setArtifacts(evt.artifacts);
          setTotalUsage(evt.totalUsage ?? null);
          setRunOutcome('done');
          setIsRunning(false);
          setPendingApproval(null);
          onStreamStateChange({
            isStreaming: false,
            thinking: '',
            durationSec: (Date.now() - startTsRef.current) / 1000,
            lastTokens: evt.totalUsage?.totalTokens,
            lastCostUsd: evt.totalUsage?.cost?.total,
          });
          void onRefreshUsage();
          onToast('制片 Agent 五阶段流水线已完成', 'ok');
          break;
        }
        case 'run_aborted': {
          setRunOutcome('aborted');
          setIsRunning(false);
          setPendingApproval(null);
          if (evt.stage) {
            setStageStatuses((prev) => ({ ...prev, [evt.stage!]: 'aborted' }));
          }
          if (evt.partialArtifacts) {
            setArtifacts(evt.partialArtifacts);
          }
          onStreamStateChange({ isStreaming: false, thinking: '' });
          onToast('已中断制片流水线', 'info');
          break;
        }
        case 'run_error': {
          setRunOutcome('error');
          setRunError(evt.error);
          setIsRunning(false);
          setPendingApproval(null);
          if (evt.stage) {
            setStageStatuses((prev) => ({ ...prev, [evt.stage!]: 'error' }));
          }
          onStreamStateChange({ isStreaming: false, thinking: '' });
          onToast(`流水线运行出错：${evt.error}`, 'error');
          break;
        }
      }
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [onRefreshUsage, onStreamStateChange, onToast]);

  const handleStartRun = async () => {
    if (!concept.trim()) {
      onToast('请先输入创意概念', 'warn');
      return;
    }
    if (!activeProvider || !activeModel || !providerConnected) {
      onToast('请先前往「模型与鉴权」连接可用模型', 'warn');
      onNavigateTab('models');
      return;
    }

    const clientRunId = `agent_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    activeRunIdRef.current = clientRunId;
    setRunId(clientRunId);
    setIsRunning(true);
    setRunOutcome('idle');
    setRunError(null);
    setArtifacts(null);
    setTotalUsage(null);
    setReworkLog([]);
    setPendingApproval(null);
    setApprovalFeedback('');
    setStageStatuses(initialStageStatuses());
    setStageAttempts({ script: 0, review: 0, assets: 0, storyboard: 0, media_prompts: 0 });
    setStageTexts({ script: '', review: '', assets: '', storyboard: '', media_prompts: '' });
    setStageThinking({ script: '', review: '', assets: '', storyboard: '', media_prompts: '' });
    setSelectedStage('script');
    startTsRef.current = Date.now();
    onStreamStateChange({ isStreaming: true, thinking: '', durationSec: null });

    try {
      const finalEvent = await piAgentRun({
        runId: clientRunId,
        title: title.trim() || undefined,
        concept: concept.trim(),
        duration,
        provider: activeProvider,
        modelId: activeModel,
        thinkingLevel,
        reviewThreshold,
        maxReworkRounds,
        pauseForApproval,
      });

      if (finalEvent?.type === 'run_done') {
        setArtifacts(finalEvent.artifacts);
        setTotalUsage(finalEvent.totalUsage ?? null);
        setRunOutcome('done');
        await onRefreshUsage();
      } else if (finalEvent?.type === 'run_aborted') {
        setRunOutcome('aborted');
        if (finalEvent.partialArtifacts) setArtifacts(finalEvent.partialArtifacts);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setRunError(msg);
      setRunOutcome('error');
      onToast(`启动制片 Agent 失败：${msg}`, 'error');
    } finally {
      setIsRunning(false);
      onStreamStateChange({
        isStreaming: false,
        thinking: '',
        durationSec: (Date.now() - startTsRef.current) / 1000,
      });
    }
  };

  const handleApprove = async (approved: boolean) => {
    if (!runId || !pendingApproval) return;
    if (!approved && !approvalFeedback.trim()) {
      onToast('请填写修改意见后再提交返工', 'warn');
      return;
    }
    setSubmittingApproval(true);
    try {
      await piAgentApprove(runId, approved, approved ? undefined : approvalFeedback.trim());
      setApprovalFeedback('');
      setPendingApproval(null);
      onToast(approved ? '已通过，继续推进下一阶段' : '已发送修改意见，正在返工重做', 'info');
    } catch (err) {
      onToast(`操作失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      setSubmittingApproval(false);
    }
  };

  const handleAbort = async () => {
    if (!runId) return;
    try {
      await piAgentAbort(runId);
      onToast('已请求中断制片流水线', 'info');
    } catch (err) {
      onToast(`中断失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    }
  };

  const handleImportAsProject = async (targetTab: WorkflowTab = 'screenplay') => {
    if (!artifacts) return;
    setImporting(true);
    try {
      const archive = makeArchiveFromArtifacts({
        title,
        concept,
        duration,
        artifacts,
      });
      const res = await importProjectArchive(JSON.stringify(archive));
      await onCommitArchive(res, targetTab);
      onToast(`已导入项目《${res.projectName || title || '未命名'}》`, 'ok');
    } catch (err) {
      onToast(`导入项目失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      setImporting(false);
    }
  };

  const currentOutputText = stageTexts[selectedStage] || '';
  const currentThinkingText = stageThinking[selectedStage] || '';
  const currentStageMeta = STAGE_DEFS.find((s) => s.id === selectedStage) ?? STAGE_DEFS[0];

  const completedCount = useMemo(
    () => STAGE_DEFS.filter((s) => stageStatuses[s.id] === 'done').length,
    [stageStatuses]
  );

  return (
    <main className="flex-1 overflow-y-auto bg-paper px-6 py-8 lg:px-10">
      <div className="mx-auto max-w-[1040px] space-y-6">
        {/* Header */}
        <header className="flex flex-wrap items-end justify-between gap-4 border-b border-paper-border pb-5">
          <div>
            <span className="text-[12px] font-medium tracking-[0.06em] text-accent">
              AGENTIC DIRECTOR PIPELINE
            </span>
            <h1 className="script-heading mt-1">制片 Agent 流水线</h1>
            <p className="mt-1 text-[13px] text-ink-muted">
              由 <code className="font-mono text-[12px]">pi-agent-core</code> 驱动五阶段自动制片，支持质量评审自动返工与人工确认门控。
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <StatusPill tone={providerConnected ? 'ok' : 'warn'} dot>
              {activeModel
                ? `${activeProvider ?? ''} · ${activeModel}`
                : '未配置默认模型'}
            </StatusPill>
            {isRunning ? (
              <EditorialButton
                variant="danger"
                size="sm"
                icon={<Square className="h-3 w-3 fill-current" />}
                onClick={() => void handleAbort()}
              >
                中断运行
              </EditorialButton>
            ) : (
              <EditorialButton
                variant="primary"
                size="sm"
                icon={<Play className="h-3.5 w-3.5" />}
                onClick={() => void handleStartRun()}
              >
                启动全流程制片
              </EditorialButton>
            )}
          </div>
        </header>

        {/* Configuration Form */}
        <EditorialCard padding="md" className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <SectionLabel>制片任务简报</SectionLabel>
            <button
              type="button"
              disabled={isRunning}
              onClick={() => {
                setTitle(QUICK_FILL_DRAMA.title);
                setConcept(QUICK_FILL_DRAMA.concept);
                setDuration(QUICK_FILL_DRAMA.duration);
              }}
              className="inline-flex items-center gap-1 rounded-[4px] border border-paper-border bg-paper px-2.5 py-1 text-[12px] text-accent transition-colors hover:bg-accent-soft cursor-pointer disabled:opacity-50"
            >
              <Sparkles className="h-3 w-3" />
              填入示例《末班地铁的失物招领》
            </button>
          </div>

          <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
            <div className="space-y-3 lg:col-span-7">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div className="sm:col-span-2">
                  <label className="mb-1 block text-[12px] font-medium text-ink-muted">
                    项目标题
                  </label>
                  <input
                    type="text"
                    disabled={isRunning}
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    placeholder="例如：末班地铁的失物招领"
                    className="h-9 w-full rounded-[4px] border border-paper-border bg-paper px-3 text-[13px] text-ink placeholder:text-ink-muted/60 focus:border-accent"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[12px] font-medium text-ink-muted">
                    目标时长
                  </label>
                  <select
                    disabled={isRunning}
                    value={duration}
                    onChange={(e) => setDuration(e.target.value)}
                    className="h-9 w-full rounded-[4px] border border-paper-border bg-paper px-2.5 text-[13px] text-ink focus:border-accent"
                  >
                    <option value="3分钟">3 分钟</option>
                    <option value="5分钟">5 分钟</option>
                    <option value="8分钟">8 分钟</option>
                    <option value="15分钟">15 分钟</option>
                    <option value="30分钟">30 分钟</option>
                  </select>
                </div>
              </div>

              <div>
                <label className="mb-1 block text-[12px] font-medium text-ink-muted">
                  创意概念
                </label>
                <textarea
                  rows={4}
                  disabled={isRunning}
                  value={concept}
                  onChange={(e) => setConcept(e.target.value)}
                  placeholder="描述核心人物、戏剧冲突、时空氛围与情感落点…"
                  className="w-full resize-y rounded-[4px] border border-paper-border bg-paper px-3 py-2 text-[13px] leading-[21px] text-ink placeholder:text-ink-muted/60 focus:border-accent"
                />
              </div>
            </div>

            <div className="space-y-4 rounded-[6px] border border-paper-border bg-paper p-4 lg:col-span-5">
              <div>
                <div className="mb-1 flex items-center justify-between text-[12px]">
                  <span className="font-medium text-ink-muted">评审及格阈值</span>
                  <span className="font-mono-tabular font-semibold text-ink">
                    {reviewThreshold} 分
                  </span>
                </div>
                <input
                  type="range"
                  min={50}
                  max={95}
                  step={1}
                  disabled={isRunning}
                  value={reviewThreshold}
                  onChange={(e) => setReviewThreshold(Number(e.target.value))}
                  className="w-full accent-accent"
                />
                <p className="mt-1 text-[11px] text-ink-muted">
                  质量评审低于此分数时，Agent 将携带评审意见自动回炉重写剧本。
                </p>
              </div>

              <div className="flex items-center justify-between gap-3">
                <label className="text-[12px] font-medium text-ink-muted">
                  最大自动返工轮次
                </label>
                <div className="inline-flex rounded-[4px] border border-paper-border bg-surface p-0.5">
                  {[0, 1, 2, 3].map((n) => (
                    <button
                      key={n}
                      type="button"
                      disabled={isRunning}
                      onClick={() => setMaxReworkRounds(n)}
                      className={`h-7 w-8 rounded-[3px] font-mono-tabular text-[12px] font-medium cursor-pointer disabled:opacity-50 ${
                        maxReworkRounds === n
                          ? 'bg-accent text-white'
                          : 'text-ink-muted hover:text-ink'
                      }`}
                    >
                      {n}
                    </button>
                  ))}
                </div>
              </div>

              <div className="flex items-center justify-between gap-3 border-t border-paper-border pt-3">
                <div>
                  <div className="text-[12px] font-medium text-ink">人工确认门控</div>
                  <div className="text-[11px] text-ink-muted">
                    每阶段完成后暂停，等待你通过或提意见返工
                  </div>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={pauseForApproval}
                  disabled={isRunning}
                  onClick={() => setPauseForApproval((v) => !v)}
                  className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition-colors cursor-pointer disabled:opacity-50 ${
                    pauseForApproval
                      ? 'border-accent bg-accent'
                      : 'border-border-strong bg-paper-muted'
                  }`}
                >
                  <span
                    className={`inline-block h-4 w-4 rounded-full bg-white shadow transition-transform ${
                      pauseForApproval ? 'translate-x-5.5' : 'translate-x-0.5'
                    }`}
                  />
                </button>
              </div>
            </div>
          </div>

          {!isTauri() ? (
            <p className="text-[12px] text-warn">
              当前处于浏览器预览模式，启动制片 Agent 需在 Tauri 桌面端运行。
            </p>
          ) : null}
        </EditorialCard>

        {/* 5-Stage Horizontal Progress Track */}
        <section className="space-y-3">
          <div className="flex items-center justify-between">
            <SectionLabel>五阶段执行轨迹</SectionLabel>
            <span className="font-mono-tabular text-[12px] text-ink-muted">
              已完成 {completedCount} / {STAGE_DEFS.length}
            </span>
          </div>

          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-5">
            {STAGE_DEFS.map((stage) => {
              const st = stageStatuses[stage.id];
              const meta = statusPillMeta(st);
              const attempt = stageAttempts[stage.id];
              const isSelected = selectedStage === stage.id;
              const isLive = activeStage === stage.id && isRunning;

              return (
                <button
                  key={stage.id}
                  type="button"
                  onClick={() => setSelectedStage(stage.id)}
                  className={`flex flex-col items-start rounded-[6px] border p-3.5 text-left transition-colors cursor-pointer ${
                    isSelected
                      ? 'border-accent bg-surface shadow-[0_1px_4px_rgba(0,0,0,0.06)]'
                      : 'border-paper-border bg-surface/80 hover:border-border-strong hover:bg-surface'
                  }`}
                >
                  <div className="flex w-full items-center justify-between gap-2">
                    <span className="font-mono-tabular text-[11px] font-medium text-accent">
                      {stage.code}
                    </span>
                    <StatusPill tone={meta.tone} dot={isLive || st === 'awaiting_approval'}>
                      {meta.label}
                    </StatusPill>
                  </div>
                  <div className="mt-2 font-display text-[14px] font-semibold text-ink">
                    {stage.label}
                  </div>
                  <div className="mt-0.5 text-[11px] text-ink-muted">{stage.subtitle}</div>
                  {attempt > 1 ? (
                    <span className="mt-2 inline-flex items-center gap-1 font-mono-tabular text-[11px] text-warn">
                      <RotateCcw className="h-3 w-3" />
                      第 {attempt} 轮
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>
        </section>

        {/* Human Approval Gate Card */}
        {pendingApproval ? (
          <EditorialCard
            padding="md"
            className="border-info/40 bg-info-soft/40 space-y-3"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <ShieldAlert className="h-4 w-4 text-info" />
                <span className="font-display text-[16px] font-semibold text-ink">
                  人工确认门控：{stageLabel(pendingApproval.stage)}（第 {pendingApproval.attempt} 轮）
                </span>
              </div>
              <StatusPill tone="info" dot>
                等待审批
              </StatusPill>
            </div>

            {pendingApproval.review && typeof pendingApproval.review.score === 'number' ? (
              <div className="text-[12px] text-ink-muted">
                评审得分：
                <span className="font-mono-tabular font-semibold text-ink">
                  {String(pendingApproval.review.score)} / 100
                </span>
                {typeof pendingApproval.review.summary === 'string'
                  ? ` — ${pendingApproval.review.summary}`
                  : ''}
              </div>
            ) : null}

            <textarea
              rows={2}
              value={approvalFeedback}
              onChange={(e) => setApprovalFeedback(e.target.value)}
              placeholder="如需返工，在此填写具体修改意见（例如：压缩开场铺垫，加强陈叔的潜台词）…"
              className="w-full resize-none rounded-[4px] border border-paper-border bg-surface px-3 py-2 text-[13px] text-ink placeholder:text-ink-muted/60 focus:border-accent"
            />

            <div className="flex flex-wrap items-center justify-end gap-2">
              <EditorialButton
                variant="secondary"
                size="sm"
                loading={submittingApproval}
                icon={<RefreshCw className="h-3.5 w-3.5" />}
                onClick={() => void handleApprove(false)}
              >
                提出修改意见并返工
              </EditorialButton>
              <EditorialButton
                variant="primary"
                size="sm"
                loading={submittingApproval}
                icon={<Check className="h-3.5 w-3.5" />}
                onClick={() => void handleApprove(true)}
              >
                通过并继续
              </EditorialButton>
            </div>
          </EditorialCard>
        ) : null}

        {/* Error Banner */}
        {runError ? (
          <EditorialCard padding="sm" className="border-danger/40 bg-danger-soft/50">
            <div className="flex items-start gap-2 text-[13px] text-danger">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{runError}</span>
            </div>
          </EditorialCard>
        ) : null}

        {/* Run Done Summary & One-Click Project Import */}
        {runOutcome === 'done' && artifacts ? (
          <EditorialCard
            padding="md"
            className="border-ok/40 bg-ok-soft/30 space-y-3"
          >
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <CheckCircle2 className="h-4.5 w-4.5 text-ok" />
                <div>
                  <div className="font-display text-[16px] font-semibold text-ink">
                    制片流水线已完成
                  </div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-3 font-mono-tabular text-[12px] text-ink-muted">
                    <span>
                      累计 Token：{formatTokens(totalUsage?.totalTokens ?? 0)}
                    </span>
                    <span>·</span>
                    <span>
                      累计费用：{formatCost(totalUsage?.cost?.total ?? 0)}
                    </span>
                    <span>·</span>
                    <span>返工次数：{reworkLog.length}</span>
                  </div>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <EditorialButton
                  variant="secondary"
                  size="sm"
                  loading={importing}
                  onClick={() => void handleImportAsProject('seedance')}
                >
                  导入并查看分镜
                </EditorialButton>
                <EditorialButton
                  variant="primary"
                  size="sm"
                  loading={importing}
                  icon={<FolderPlus className="h-3.5 w-3.5" />}
                  onClick={() => void handleImportAsProject('screenplay')}
                >
                  一键导入为项目
                </EditorialButton>
              </div>
            </div>
          </EditorialCard>
        ) : null}

        {/* Live Output & Rework Log */}
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
          <div className="space-y-4 lg:col-span-8">
            <EditorialCard padding="md" className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-paper-border pb-3">
                <div className="flex items-center gap-2">
                  <Workflow className="h-4 w-4 text-accent" />
                  <h2 className="font-display text-[16px] font-semibold text-ink">
                    {currentStageMeta.code} · {currentStageMeta.label}
                  </h2>
                </div>
                <StatusPill
                  tone={statusPillMeta(stageStatuses[selectedStage]).tone}
                  dot={stageStatuses[selectedStage] === 'running'}
                >
                  {statusPillMeta(stageStatuses[selectedStage]).label}
                </StatusPill>
              </div>

              {(currentThinkingText || (isRunning && activeStage === selectedStage)) ? (
                <ThinkingDisclosure
                  thinking={currentThinkingText}
                  isStreaming={isRunning && activeStage === selectedStage}
                  title={`${currentStageMeta.label} · 推理过程`}
                />
              ) : null}

              <div className="min-h-[300px] max-h-[520px] overflow-y-auto rounded-[4px] border border-paper-border bg-paper p-4">
                {currentOutputText ? (
                  <pre className="whitespace-pre-wrap break-words font-sans text-[13px] leading-[22px] text-ink">
                    {currentOutputText}
                    {isRunning && activeStage === selectedStage ? (
                      <span className="streaming-cursor" aria-hidden="true" />
                    ) : null}
                  </pre>
                ) : (
                  <p className="text-[13px] text-ink-muted">
                    {isRunning && activeStage === selectedStage
                      ? '正在等待模型输出本阶段内容…'
                      : '启动流水线后，各阶段流式输出与结构化产物将在此实时呈现。'}
                  </p>
                )}
              </div>
            </EditorialCard>
          </div>

          <div className="space-y-4 lg:col-span-4">
            <EditorialCard padding="md" className="space-y-3">
              <SectionLabel>评审与返工日志</SectionLabel>
              {reworkLog.length === 0 ? (
                <p className="text-[12px] leading-[20px] text-ink-muted">
                  暂无自动返工记录。若质量评审得分低于阈值（当前 {reviewThreshold} 分），系统会自动记录返工轨迹与改进意见。
                </p>
              ) : (
                <ul className="space-y-2.5">
                  {reworkLog.map((entry) => (
                    <li
                      key={entry.id}
                      className="rounded-[4px] border border-warn/30 bg-warn-soft/40 p-3 text-[12px]"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium text-ink">
                          {stageLabel(entry.stage)} · 第 {entry.attempt} 轮
                        </span>
                        <span className="font-mono-tabular text-[11px] text-warn">
                          {entry.score} / {entry.threshold}
                        </span>
                      </div>
                      <p className="mt-1 whitespace-pre-wrap text-ink-muted">
                        {entry.feedback}
                      </p>
                      <div className="mt-1.5 font-mono-tabular text-[11px] text-ink-muted/80">
                        {entry.ts}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </EditorialCard>
          </div>
        </div>
      </div>
    </main>
  );
}
