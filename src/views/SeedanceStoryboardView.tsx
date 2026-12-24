import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  Clapperboard,
  Copy,
  Download,
  Play,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Square,
} from 'lucide-react';
import {
  EditorialButton,
  EditorialCard,
  EmptySheetState,
  SectionLabel,
  StatusPill,
} from '../components/EditorialPrimitives';
import { buildStoryboardCsv, exportTextWithDialog } from '../lib/export';
import { streamPiGeneration, type StreamPiHandle } from '../lib/pi';
import {
  getRecentScriptTasks,
  loadScriptTask,
  runPromptQualityCheck,
  seedanceGetAnalysis,
  seedanceListUnits,
} from '../lib/tauri';
import type {
  MediaReviewResult,
  ScriptTaskSummary,
  SeedanceAnalysis,
  SeedanceUnit,
  ThinkingLevel,
  WorkflowTab,
} from '../types/cineforge';

export interface SeedanceStoryboardViewProps {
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

interface UnitCardData {
  unitIndex: number;
  title: string;
  durationSec: number;
  subShotCount: number;
  sceneType: string;
  summary: string;
  copyArea: string;
  noteArea: string;
  status: 'pending' | 'running' | 'done' | 'failed';
  errorMessage?: string;
}

interface StoredSeedancePayload {
  analysis: SeedanceAnalysis | null;
  units: UnitCardData[];
}

function storageKey(taskId: string): string {
  return `cineforge:seedance:${taskId}`;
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

function evaluateUnitsClientFallback(units: UnitCardData[]): MediaReviewResult {
  const completed = units.filter((u) => u.copyArea.trim().length > 0);
  if (completed.length === 0) {
    return {
      score: 0,
      summary: '当前尚无已生成的 COPY 区提示词，请先生成分镜单元。',
      issues: [{ severity: 'high', message: '缺少可质检的分镜单元内容' }],
    };
  }
  const issues: Array<{ severity: string; message: string; suggestion?: string }> = [];
  let points = 100;

  let cameraHits = 0;
  let lightingHits = 0;
  for (const u of completed) {
    const text = u.copyArea;
    if (text.length < 60) {
      points -= 8;
      issues.push({
        severity: 'medium',
        message: `单元 ${String(u.unitIndex + 1).padStart(2, '0')} 提示词偏短（${text.length} 字）`,
        suggestion: '补充主体动作、机位运动、光线方向与环境音细节',
      });
    }
    if (/(镜头|特写|中景|全景|远景|推|拉|摇|移|跟|俯|仰|camera|shot|pan|dolly)/i.test(text)) {
      cameraHits += 1;
    }
    if (/(光|色温|逆光|侧光|霓虹|日光|阴影|黄昏|lighting|warm|cool|shadow)/i.test(text)) {
      lightingHits += 1;
    }
  }
  if (cameraHits < completed.length) {
    points -= 10;
    issues.push({
      severity: 'low',
      message: `${completed.length - cameraHits} 个单元缺少明确景别或运镜描述`,
    });
  }
  if (lightingHits < Math.ceil(completed.length / 2)) {
    points -= 8;
    issues.push({
      severity: 'low',
      message: '光影与色温词覆盖偏少，建议统一相邻单元影调',
    });
  }
  if (units.some((u) => u.status === 'failed')) {
    points -= 12;
    issues.push({
      severity: 'high',
      message: '存在生成失败的分镜单元，建议点击「重试失败单元」',
    });
  }
  const score = Math.max(0, Math.min(100, points));
  return {
    score,
    summary: `本地结构质检完成：${completed.length}/${units.length} 单元包含有效 COPY 提示词。`,
    dimensions: [
      {
        name: '完整度',
        score: Math.round((completed.length / Math.max(1, units.length)) * 100),
      },
      {
        name: '镜头语言',
        score: Math.round((cameraHits / Math.max(1, completed.length)) * 100),
      },
      {
        name: '光影影调',
        score: Math.round((lightingHits / Math.max(1, completed.length)) * 100),
      },
    ],
    issues,
  };
}

function mapDbUnits(dbUnits: SeedanceUnit[]): UnitCardData[] {
  return dbUnits.map((u, idx) => ({
    unitIndex: typeof u.unitIndex === 'number' ? u.unitIndex : idx,
    title: u.sceneType || `分镜单元 ${idx + 1}`,
    durationSec: u.durationSec ?? 10,
    subShotCount: u.subShotCount ?? 3,
    sceneType: u.sceneType || '叙事镜头',
    summary: '',
    copyArea: u.copyArea || '',
    noteArea: u.noteAreaJson || '',
    status:
      u.status === 'done' || u.status === 'completed'
        ? 'done'
        : u.status === 'failed' || u.status === 'error'
          ? 'failed'
          : u.status === 'running'
            ? 'running'
            : 'pending',
    errorMessage: u.errorMessage || undefined,
  }));
}

export function SeedanceStoryboardView({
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
}: SeedanceStoryboardViewProps) {
  const [tasks, setTasks] = useState<ScriptTaskSummary[]>([]);
  const [analysis, setAnalysis] = useState<SeedanceAnalysis | null>(null);
  const [units, setUnits] = useState<UnitCardData[]>([]);
  const [unitTabs, setUnitTabs] = useState<Record<number, 'copy' | 'note'>>({});
  const [concurrency, setConcurrency] = useState<number>(3);
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [isBatchRunning, setIsBatchRunning] = useState(false);
  const [qualityReport, setQualityReport] = useState<MediaReviewResult | null>(null);
  const [checkingQuality, setCheckingQuality] = useState(false);
  const [copiedIdx, setCopiedIdx] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);

  const activeHandlesRef = useRef<Map<number, StreamPiHandle>>(new Map());
  const analysisHandleRef = useRef<StreamPiHandle | null>(null);
  const batchAbortedRef = useRef(false);

  const persistLocal = useCallback(
    (taskId: string, nextAnalysis: SeedanceAnalysis | null, nextUnits: UnitCardData[]) => {
      try {
        const payload: StoredSeedancePayload = {
          analysis: nextAnalysis,
          units: nextUnits,
        };
        localStorage.setItem(storageKey(taskId), JSON.stringify(payload));
      } catch {
        // Ignore quota errors
      }
    },
    []
  );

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
      setAnalysis(null);
      setUnits([]);
      setQualityReport(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setQualityReport(null);

    void Promise.all([
      seedanceGetAnalysis(activeTaskId).catch(() => null),
      seedanceListUnits(activeTaskId).catch(() => []),
    ])
      .then(([dbAnalysis, dbUnits]) => {
        if (cancelled) return;
        let localPayload: StoredSeedancePayload | null = null;
        try {
          const raw = localStorage.getItem(storageKey(activeTaskId));
          if (raw) localPayload = JSON.parse(raw) as StoredSeedancePayload;
        } catch {
          localPayload = null;
        }

        if (dbUnits.length > 0) {
          setAnalysis(dbAnalysis ?? localPayload?.analysis ?? null);
          setUnits(mapDbUnits(dbUnits));
        } else if (localPayload?.units?.length) {
          setAnalysis(localPayload.analysis ?? dbAnalysis ?? null);
          setUnits(localPayload.units);
        } else {
          setAnalysis(dbAnalysis);
          setUnits([]);
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [activeTaskId]);

  useEffect(() => {
    const handles = activeHandlesRef.current;
    return () => {
      analysisHandleRef.current?.abort();
      for (const h of handles.values()) {
        void h.abort();
      }
      handles.clear();
    };
  }, []);

  const totalSec = useMemo(
    () => units.reduce((sum, u) => sum + (u.durationSec || 0), 0),
    [units]
  );
  const doneCount = useMemo(
    () => units.filter((u) => u.status === 'done').length,
    [units]
  );
  const failedCount = useMemo(
    () => units.filter((u) => u.status === 'failed').length,
    [units]
  );

  const runPhaseAD = async () => {
    if (!activeTaskId) return;
    if (!activeProvider || !activeModel || !providerConnected) {
      onToast('请先前往「模型与鉴权」配置可用模型', 'warn');
      onNavigateTab('models');
      return;
    }

    const detail = await loadScriptTask(activeTaskId).catch(() => null);
    const scriptBody =
      detail?.scriptBody ||
      detail?.body ||
      detail?.content ||
      (Array.isArray(detail?.sections)
        ? detail.sections.map((s) => `${s.title ?? ''}\n${s.content ?? ''}`).join('\n\n')
        : '') ||
      detail?.inputSummary ||
      '';

    if (!scriptBody.trim()) {
      onToast('当前任务暂无剧本正文，请先在「剧本工作坊」定稿', 'warn');
      return;
    }

    setIsAnalyzing(true);
    const startTs = Date.now();
    onStreamStateChange({ isStreaming: true, thinking: '', durationSec: null });

    const systemPrompt =
      '你是电影分镜导演与 Seedance 视频拆解专家。请执行 Phase A–D（结构拆解、情绪曲线、节拍切分、生成单元规划），严格输出 JSON，不附带额外文字。';
    const userPrompt = [
      '请把以下剧本拆分为 4–8 个可连续生成的 Seedance 分镜单元，返回严格 JSON：',
      '{"structureType":"三幕式/双线叙事等","totalSec":60,"emotionMap":[{"phase":"开场","emotion":"克制悬念","intensity":0.4}],"units":[{"unitIndex":0,"title":"","durationSec":10,"subShotCount":3,"sceneType":"","summary":""}]}',
      `【剧本正文】\n${scriptBody.slice(0, 14000)}`,
    ].join('\n\n');

    const handle = streamPiGeneration({
      sessionKey: `seedance:phase-ad:${activeTaskId}`,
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
          durationSec: (Date.now() - startTs) / 1000,
        });
      },
    });
    analysisHandleRef.current = handle;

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
        onToast('已中断 Phase A–D 分析', 'info');
        return;
      }

      const parsed = extractJson(result.text);
      const rawUnits = Array.isArray(parsed?.units) ? parsed.units : [];
      if (!parsed || rawUnits.length === 0) {
        onToast('未能解析 Phase A–D 单元规划，请重试', 'error');
        return;
      }

      const nextUnits: UnitCardData[] = rawUnits.map((raw, idx) => {
        const obj = (raw ?? {}) as Record<string, unknown>;
        return {
          unitIndex: typeof obj.unitIndex === 'number' ? obj.unitIndex : idx,
          title: String(obj.title || `单元 ${idx + 1}`),
          durationSec: Number(obj.durationSec) || 10,
          subShotCount: Number(obj.subShotCount) || 3,
          sceneType: String(obj.sceneType || '叙事镜头'),
          summary: String(obj.summary || ''),
          copyArea: '',
          noteArea: '',
          status: 'pending',
        };
      });

      const nextAnalysis: SeedanceAnalysis = {
        taskId: activeTaskId,
        structureType: String(parsed.structureType || '三幕结构'),
        emotionMapJson: JSON.stringify(parsed.emotionMap || []),
        unitsPlanJson: JSON.stringify(rawUnits),
        totalSec:
          Number(parsed.totalSec) ||
          nextUnits.reduce((acc, u) => acc + u.durationSec, 0),
        totalUnits: nextUnits.length,
        updatedAt: new Date().toISOString(),
      };

      setAnalysis(nextAnalysis);
      setUnits(nextUnits);
      persistLocal(activeTaskId, nextAnalysis, nextUnits);
      onToast(`已完成 Phase A–D 拆解，共规划 ${nextUnits.length} 个单元`, 'ok');
    } catch (err) {
      onStreamStateChange({
        isStreaming: false,
        thinking: '',
        durationSec: (Date.now() - startTs) / 1000,
      });
      onToast(`分析失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      analysisHandleRef.current = null;
      setIsAnalyzing(false);
    }
  };

  const generateSingleUnit = useCallback(
    async (unitIndex: number) => {
      if (!activeTaskId || !activeProvider || !activeModel || !providerConnected) return;
      const target = units.find((u) => u.unitIndex === unitIndex);
      if (!target) return;

      setUnits((prev) =>
        prev.map((u) =>
          u.unitIndex === unitIndex
            ? { ...u, status: 'running', errorMessage: undefined }
            : u
        )
      );

      const startTs = Date.now();
      const handle = streamPiGeneration({
        sessionKey: `seedance:unit:${activeTaskId}:${unitIndex}`,
        provider: activeProvider,
        modelId: activeModel,
        systemPrompt:
          '你是 Seedance 电影视频提示词设计师。请生成包含 COPY 区（直接投喂视频模型的分镜提示词，含景别、运镜、主体动作、光线色温、声音）和 NOTE 区（导演剪辑备注、衔接要点、避坑提示）的严格 JSON。',
        messages: [
          {
            role: 'user',
            content: [
              `单元编号：${String(unitIndex + 1).padStart(2, '0')} · ${target.title}`,
              `预计时长：${target.durationSec}s · 子镜头数：${target.subShotCount}`,
              `场景类型：${target.sceneType}`,
              target.summary ? `叙事内容：${target.summary}` : '',
              '请返回严格 JSON：{"copyArea":"可直接复制的完整 Seedance 分镜提示词","noteArea":"导演备注、节奏衔接与光影连续性说明"}',
            ]
              .filter(Boolean)
              .join('\n'),
            timestamp: Date.now(),
          },
        ],
        thinkingLevel,
        temperature,
        onThinkingDelta: (_d, acc) => {
          onStreamStateChange({
            isStreaming: true,
            thinking: acc,
            durationSec: (Date.now() - startTs) / 1000,
          });
        },
      });
      activeHandlesRef.current.set(unitIndex, handle);

      try {
        const result = await handle.promise;
        onStreamStateChange({
          isStreaming: activeHandlesRef.current.size > 1,
          thinking: result.thinking,
          durationSec: (Date.now() - startTs) / 1000,
          lastTokens: result.usage?.totalTokens,
          lastCostUsd: result.usage?.cost?.total,
        });

        if (result.status === 'aborted') {
          setUnits((prev) =>
            prev.map((u) =>
              u.unitIndex === unitIndex ? { ...u, status: 'pending' } : u
            )
          );
          return;
        }

        const parsed = extractJson(result.text);
        const copyArea =
          parsed && typeof parsed.copyArea === 'string'
            ? parsed.copyArea
            : result.text.trim();
        const noteArea =
          parsed && typeof parsed.noteArea === 'string'
            ? parsed.noteArea
            : '请核对前后单元的景别与色温衔接。';

        setUnits((prev) => {
          const next = prev.map((u) =>
            u.unitIndex === unitIndex
              ? { ...u, copyArea, noteArea, status: 'done' as const, errorMessage: undefined }
              : u
          );
          persistLocal(activeTaskId, analysis, next);
          return next;
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setUnits((prev) => {
          const next = prev.map((u) =>
            u.unitIndex === unitIndex
              ? { ...u, status: 'failed' as const, errorMessage: msg }
              : u
          );
          persistLocal(activeTaskId, analysis, next);
          return next;
        });
      } finally {
        activeHandlesRef.current.delete(unitIndex);
      }
    },
    [
      activeModel,
      activeProvider,
      activeTaskId,
      analysis,
      onStreamStateChange,
      persistLocal,
      providerConnected,
      temperature,
      thinkingLevel,
      units,
    ]
  );

  const runBatch = async (onlyFailed: boolean) => {
    if (!activeTaskId) return;
    if (!activeProvider || !activeModel || !providerConnected) {
      onToast('请先前往「模型与鉴权」配置可用模型', 'warn');
      onNavigateTab('models');
      return;
    }

    const targets = units.filter((u) =>
      onlyFailed ? u.status === 'failed' : u.status !== 'done'
    );
    if (targets.length === 0) {
      onToast(onlyFailed ? '当前没有失败单元' : '所有单元均已生成', 'info');
      return;
    }

    batchAbortedRef.current = false;
    setIsBatchRunning(true);
    const limit = Math.max(1, Math.min(6, concurrency));
    let cursor = 0;

    const worker = async () => {
      while (!batchAbortedRef.current) {
        const idx = cursor++;
        if (idx >= targets.length) break;
        await generateSingleUnit(targets[idx].unitIndex);
      }
    };

    try {
      await Promise.all(
        Array.from({ length: Math.min(limit, targets.length) }, () => worker())
      );
      await onRefreshUsage();
      if (batchAbortedRef.current) {
        onToast('已中断批量生成队列', 'info');
      } else {
        onToast(`批量任务完成（并发 ${limit}）`, 'ok');
      }
    } finally {
      setIsBatchRunning(false);
    }
  };

  const handleAbortAll = async () => {
    batchAbortedRef.current = true;
    await analysisHandleRef.current?.abort();
    for (const handle of activeHandlesRef.current.values()) {
      await handle.abort();
    }
    onStreamStateChange({ isStreaming: false, thinking: '' });
  };

  const handleQualityCheck = async () => {
    if (!activeTaskId) return;
    setCheckingQuality(true);
    try {
      const dbReport = await runPromptQualityCheck(activeTaskId);
      if (dbReport && typeof dbReport.score === 'number' && dbReport.score > 0) {
        setQualityReport(dbReport);
      } else {
        setQualityReport(evaluateUnitsClientFallback(units));
      }
      onToast('提示词质检已完成', 'ok');
    } catch {
      setQualityReport(evaluateUnitsClientFallback(units));
      onToast('已使用本地结构规则完成质检', 'info');
    } finally {
      setCheckingQuality(false);
    }
  };

  const handleExportCsv = async () => {
    if (units.length === 0) {
      onToast('暂无可导出的分镜单元', 'warn');
      return;
    }
    try {
      const taskTitle =
        tasks.find((t) => t.taskId === activeTaskId)?.projectName || 'seedance-storyboard';
      const safeName = taskTitle.replace(/[\\/:*?"<>|]/g, '_');
      const mapped: SeedanceUnit[] = units.map((u) => ({
        unitIndex: u.unitIndex + 1,
        durationSec: u.durationSec,
        sceneType: u.sceneType || u.title,
        subShotCount: u.subShotCount,
        copyArea: u.copyArea,
        noteAreaJson: u.noteArea,
        status: u.status,
        errorMessage: u.errorMessage,
      }));
      const csv = buildStoryboardCsv(mapped);
      const res = await exportTextWithDialog({
        defaultName: `${safeName}.csv`,
        filterName: 'CSV 分镜表',
        extensions: ['csv'],
        content: csv,
      });
      if (!res.cancelled) {
        onToast('分镜 CSV 已导出（UTF-8 BOM）', 'ok');
      }
    } catch (err) {
      onToast(`导出 CSV 失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    }
  };

  const handleCopyUnit = async (unit: UnitCardData) => {
    try {
      await navigator.clipboard.writeText(unit.copyArea);
      setCopiedIdx(unit.unitIndex);
      window.setTimeout(
        () => setCopiedIdx((prev) => (prev === unit.unitIndex ? null : prev)),
        1500
      );
      onToast(`已复制单元 ${String(unit.unitIndex + 1).padStart(2, '0')} COPY 区`, 'ok');
    } catch {
      onToast('复制失败', 'warn');
    }
  };

  return (
    <main className="flex-1 overflow-y-auto bg-paper px-6 py-8 lg:px-10">
      <div className="mx-auto max-w-[960px] space-y-6">
        {/* Header */}
        <header className="flex flex-wrap items-end justify-between gap-4 border-b border-paper-border pb-5">
          <div>
            <span className="text-[12px] font-medium tracking-[0.06em] text-accent">
              SEEDANCE PIPELINE
            </span>
            <h1 className="script-heading mt-1">分镜与 Seedance 单元</h1>
            <p className="mt-1 text-[13px] text-ink-muted">
              执行 Phase A–D 结构拆解，按可调并发度流式生成可直接投喂的 COPY / NOTE 分镜单元。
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

            {isAnalyzing || isBatchRunning ? (
              <EditorialButton
                variant="danger"
                size="sm"
                icon={<Square className="h-3 w-3 fill-current" />}
                onClick={() => void handleAbortAll()}
              >
                中断
              </EditorialButton>
            ) : (
              <EditorialButton
                variant="primary"
                size="sm"
                disabled={!activeTaskId}
                icon={<Sparkles className="h-3.5 w-3.5" />}
                onClick={() => void runPhaseAD()}
              >
                Phase A–D 结构分析
              </EditorialButton>
            )}
          </div>
        </header>

        {!activeTaskId ? (
          <EmptySheetState
            eyebrow="NO FINALIZED TASK"
            title="尚无关联的剧本任务"
            description="请先在「剧本工作坊」定稿剧本任务，即可拆解分镜并批量生成 Seedance 单元。"
            icon={<Clapperboard className="h-4 w-4" />}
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
            {/* Pipeline Control Bar */}
            <EditorialCard tone="muted" padding="sm">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-3 text-[12px] text-ink-muted">
                  <span className="font-mono-tabular">
                    单元 <strong className="text-ink">{doneCount}/{units.length}</strong>
                  </span>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono-tabular">
                    总时长 <strong className="text-ink">{totalSec}s</strong>
                  </span>
                  {analysis?.structureType ? (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>结构：{analysis.structureType}</span>
                    </>
                  ) : null}
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <label className="inline-flex items-center gap-1.5 text-[12px] text-ink-muted">
                    <span>并发</span>
                    <select
                      value={concurrency}
                      onChange={(e) => setConcurrency(Number(e.target.value))}
                      className="h-8 rounded-[4px] border border-paper-border bg-surface px-2 font-mono-tabular text-[12px] text-ink"
                    >
                      {[1, 2, 3, 4, 5, 6].map((n) => (
                        <option key={n} value={n}>
                          {n}
                        </option>
                      ))}
                    </select>
                  </label>

                  <EditorialButton
                    variant="secondary"
                    size="sm"
                    disabled={units.length === 0 || isBatchRunning || isAnalyzing}
                    icon={<Play className="h-3 w-3" />}
                    onClick={() => void runBatch(false)}
                  >
                    批量生成全部单元
                  </EditorialButton>

                  {failedCount > 0 ? (
                    <EditorialButton
                      variant="secondary"
                      size="sm"
                      disabled={isBatchRunning || isAnalyzing}
                      icon={<RefreshCw className="h-3 w-3" />}
                      onClick={() => void runBatch(true)}
                    >
                      重试失败单元 ({failedCount})
                    </EditorialButton>
                  ) : null}

                  <EditorialButton
                    variant="secondary"
                    size="sm"
                    loading={checkingQuality}
                    disabled={units.length === 0}
                    icon={<ShieldCheck className="h-3.5 w-3.5" />}
                    onClick={() => void handleQualityCheck()}
                  >
                    提示词质检
                  </EditorialButton>

                  <EditorialButton
                    variant="secondary"
                    size="sm"
                    disabled={units.length === 0}
                    icon={<Download className="h-3.5 w-3.5" />}
                    onClick={() => void handleExportCsv()}
                  >
                    导出分镜 CSV
                  </EditorialButton>
                </div>
              </div>
            </EditorialCard>

            {/* Quality Report Banner */}
            {qualityReport ? (
              <EditorialCard tone="surface" padding="md" className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <SectionLabel>提示词质检报告</SectionLabel>
                  <StatusPill
                    tone={
                      qualityReport.score >= 85
                        ? 'ok'
                        : qualityReport.score >= 65
                          ? 'warn'
                          : 'danger'
                    }
                  >
                    评分 <span className="font-mono-tabular">{qualityReport.score}</span> / 100
                  </StatusPill>
                </div>
                {qualityReport.summary ? (
                  <p className="text-[13px] text-ink-muted">{qualityReport.summary}</p>
                ) : null}
                {qualityReport.dimensions?.length ? (
                  <div className="flex flex-wrap gap-3">
                    {qualityReport.dimensions.map((d) => (
                      <div
                        key={d.name}
                        className="rounded-[4px] border border-paper-border bg-paper px-3 py-1.5 text-[12px]"
                      >
                        <span className="text-ink-muted">{d.name}：</span>
                        <span className="font-mono-tabular font-medium text-ink">
                          {d.score}
                        </span>
                      </div>
                    ))}
                  </div>
                ) : null}
                {qualityReport.issues?.length ? (
                  <ul className="space-y-1.5 border-t border-paper-border pt-3 text-[12px] text-ink-muted">
                    {qualityReport.issues.map((issue, idx) => {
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
                ) : null}
              </EditorialCard>
            ) : null}

            {/* Units Grid */}
            {loading ? (
              <div className="py-12 text-center text-[13px] text-ink-muted">
                正在读取分镜单元…
              </div>
            ) : units.length === 0 ? (
              <EditorialCard tone="surface" padding="lg" className="text-center">
                <p className="text-[13px] text-ink-muted">
                  尚未生成分镜单元。点击右上角「Phase A–D 结构分析」开始拆解剧本。
                </p>
              </EditorialCard>
            ) : (
              <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                {units.map((unit) => {
                  const tab = unitTabs[unit.unitIndex] ?? 'copy';
                  return (
                    <EditorialCard key={unit.unitIndex} padding="md" className="space-y-3">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-mono-tabular text-[12px] font-medium text-accent">
                              UNIT {String(unit.unitIndex + 1).padStart(2, '0')}
                            </span>
                            <StatusPill
                              tone={
                                unit.status === 'done'
                                  ? 'ok'
                                  : unit.status === 'running'
                                    ? 'accent'
                                    : unit.status === 'failed'
                                      ? 'danger'
                                      : 'neutral'
                              }
                              dot
                            >
                              {unit.status === 'done'
                                ? '已完成'
                                : unit.status === 'running'
                                  ? '生成中'
                                  : unit.status === 'failed'
                                    ? '失败'
                                    : '待生成'}
                            </StatusPill>
                          </div>
                          <h3 className="mt-1 font-display text-[16px] font-semibold text-ink">
                            {unit.title}
                          </h3>
                          <div className="mt-1 flex items-center gap-2 font-mono-tabular text-[11px] text-ink-muted">
                            <span>{unit.durationSec}s</span>
                            <span>·</span>
                            <span>{unit.subShotCount} 镜</span>
                            <span>·</span>
                            <span>{unit.sceneType}</span>
                          </div>
                        </div>

                        <div className="flex shrink-0 items-center gap-1">
                          {unit.status === 'running' ? (
                            <EditorialButton
                              variant="danger"
                              size="sm"
                              icon={<Square className="h-3 w-3 fill-current" />}
                              onClick={() =>
                                void activeHandlesRef.current.get(unit.unitIndex)?.abort()
                              }
                            >
                              中断
                            </EditorialButton>
                          ) : (
                            <EditorialButton
                              variant="secondary"
                              size="sm"
                              onClick={() => void generateSingleUnit(unit.unitIndex)}
                            >
                              {unit.copyArea ? '重生成' : '生成'}
                            </EditorialButton>
                          )}
                        </div>
                      </div>

                      {unit.summary ? (
                        <p className="text-[12px] leading-[18px] text-ink-muted">
                          {unit.summary}
                        </p>
                      ) : null}

                      {/* COPY / NOTE Switcher */}
                      <div className="flex items-center justify-between border-t border-paper-border pt-3">
                        <div className="inline-flex rounded-[4px] border border-paper-border bg-paper p-0.5">
                          <button
                            type="button"
                            onClick={() =>
                              setUnitTabs((prev) => ({ ...prev, [unit.unitIndex]: 'copy' }))
                            }
                            className={`rounded-[3px] px-2.5 py-1 text-[11px] font-medium cursor-pointer ${
                              tab === 'copy'
                                ? 'bg-surface text-ink shadow-[0_1px_1px_rgba(0,0,0,0.08)]'
                                : 'text-ink-muted'
                            }`}
                          >
                            COPY 区
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              setUnitTabs((prev) => ({ ...prev, [unit.unitIndex]: 'note' }))
                            }
                            className={`rounded-[3px] px-2.5 py-1 text-[11px] font-medium cursor-pointer ${
                              tab === 'note'
                                ? 'bg-surface text-ink shadow-[0_1px_1px_rgba(0,0,0,0.08)]'
                                : 'text-ink-muted'
                            }`}
                          >
                            NOTE 区
                          </button>
                        </div>

                        {unit.copyArea ? (
                          <button
                            type="button"
                            onClick={() => void handleCopyUnit(unit)}
                            className="inline-flex items-center gap-1 text-[12px] text-ink-muted hover:text-ink cursor-pointer"
                          >
                            {copiedIdx === unit.unitIndex ? (
                              <Check className="h-3.5 w-3.5 text-ok" />
                            ) : (
                              <Copy className="h-3.5 w-3.5" />
                            )}
                            复制
                          </button>
                        ) : null}
                      </div>

                      <div className="min-h-[96px] whitespace-pre-wrap break-words rounded-[4px] border border-paper-border bg-paper p-3 text-[12px] leading-[20px] text-ink">
                        {unit.status === 'failed' && unit.errorMessage ? (
                          <span className="text-danger">错误：{unit.errorMessage}</span>
                        ) : tab === 'copy' ? (
                          unit.copyArea || (
                            <span className="text-ink-muted/70">尚未生成 COPY 提示词</span>
                          )
                        ) : (
                          unit.noteArea || (
                            <span className="text-ink-muted/70">暂无导演备注</span>
                          )
                        )}
                      </div>
                    </EditorialCard>
                  );
                })}
              </div>
            )}
          </>
        )}
      </div>
    </main>
  );
}
